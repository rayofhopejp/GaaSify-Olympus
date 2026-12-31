import test from 'node:test';
import assert from 'node:assert/strict';
import { App } from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { BotStack } from '../../infra/bot-stack.js';
import { TheiaStack } from '../../infra/theia-stack.js';

test('Theia uses admin-only Cognito and an isolated HTTPS function URL', () => {
  const template = Template.fromStack(new TheiaStack(new App(), 'TheiaTest'));
  template.hasResourceProperties('AWS::Cognito::UserPool', { AdminCreateUserConfig: { AllowAdminCreateUserOnly: true } });
  template.hasResourceProperties('AWS::Cognito::UserPoolClient', { ExplicitAuthFlows: Match.arrayWith(['ALLOW_ADMIN_USER_PASSWORD_AUTH']) });
  template.resourceCountIs('AWS::Lambda::Url', 1);
  template.resourceCountIs('AWS::Events::Rule', 0);
  template.hasResourceProperties('AWS::Lambda::EventSourceMapping', {
    EventSourceArn: { 'Fn::ImportValue': 'GaaSifyBot-RegistryStream' }, StartingPosition: 'TRIM_HORIZON',
    BatchSize: 4, FilterCriteria: { Filters: [{ Pattern: Match.anyValue() }] },
  });
  template.resourceCountIs('AWS::DynamoDB::Table', 2);
  template.hasResourceProperties('AWS::DynamoDB::Table', { TimeToLiveSpecification: { AttributeName: 'ttl', Enabled: true } });
  template.hasParameter('ElevenLabsSecretArn', { Default: '' });
  template.hasResourceProperties('AWS::IAM::Policy', { PolicyDocument: { Statement: Match.arrayWith([
    Match.objectLike({ Action: 'secretsmanager:GetSecretValue', Resource: { Ref: 'OpenAISecretArn' } }),
  ]) } });
  assert.ok(!JSON.stringify(template.toJSON()).includes('DiscordSecretArn'));
});

test('CDK defines serverless bot resources, encrypted queues, permanent retention and no Mac/NAT/RDS', () => {
  const template = Template.fromStack(new BotStack(new App(), 'TestBot'));
  template.resourceCountIs('AWS::Lambda::Function', 6);
  template.hasResourceProperties('AWS::Lambda::Function', { Handler: 'handlers.xGuard', Timeout: 50 });
  template.hasParameter('XGuardUserId', { Default: '' });
  template.hasParameter('XGuardUsername', { Default: '' });
  template.hasResourceProperties('AWS::Lambda::Function', { Handler: 'handlers.xGuard', Environment: { Variables: {
    X_USER_ID: { Ref: 'XGuardUserId' }, X_USERNAME: { Ref: 'XGuardUsername' },
  } } });
  template.hasResourceProperties('AWS::Events::Rule', { ScheduleExpression: 'rate(1 minute)' });
  template.hasResourceProperties('AWS::S3::Bucket', { LifecycleConfiguration: { Rules: [Match.objectLike({ ExpirationInDays: 7 })] } });
  const recipient = { 'Fn::Join': ['', ['gaasify@', { Ref: 'InboundDomain' }]] };
  template.hasParameter('TheiaUrl', { Type: 'String', Default: '' });
  template.hasParameter('InboundDomain', { Type: 'String', Default: Match.absent() });
  template.hasParameter('HostedZoneId', { Type: 'String', Default: Match.absent() });
  template.hasResourceProperties('AWS::Route53::RecordSet', { HostedZoneId: { Ref: 'HostedZoneId' } });
  template.hasResourceProperties('AWS::SES::ReceiptRule', { Rule: Match.objectLike({ Recipients: [recipient], ScanEnabled: true }) });
  template.hasResourceProperties('AWS::Lambda::Function', { Handler: 'handlers.worker', Environment: { Variables: { RECIPIENT: recipient } } });
  template.resourceCountIs('AWS::SQS::Queue', 4);
  template.hasResourceProperties('AWS::DynamoDB::Table', { BillingMode: 'PAY_PER_REQUEST',
    StreamSpecification: { StreamViewType: 'KEYS_ONLY' },
    TimeToLiveSpecification: Match.absent() });
  template.hasResourceProperties('AWS::SQS::Queue', { SqsManagedSseEnabled: true,
    RedrivePolicy: { maxReceiveCount: 5, deadLetterTargetArn: Match.anyValue() } });
  for (const resource of ['AWS::EC2::Host', 'AWS::EC2::Instance', 'AWS::EC2::NatGateway', 'AWS::RDS::DBInstance']) template.resourceCountIs(resource, 0);
  assert.ok(!JSON.stringify(template.toJSON()).includes('REPLACE_ME'));
});
test('CDK separates ingress privileges, limits HTTP database access to projected owner queries, and has no body access logs', () => {
  const template = Template.fromStack(new BotStack(new App(), 'PermissionsTest')).toJSON();
  const resources = template.Resources as Record<string, { Type: string; Properties: Record<string, unknown> }>;
  const httpPolicy = Object.entries(resources).filter(([key, value]) => key.startsWith('HttpServiceRoleDefaultPolicy') && value.Type === 'AWS::IAM::Policy');
  assert.equal(httpPolicy.length, 1);
  const policy = JSON.stringify(httpPolicy[0]![1]);
  assert.ok(policy.includes('sqs:SendMessage')); assert.deepEqual(policy.match(/dynamodb:[A-Za-z]+/g)?.sort(),
    ['dynamodb:Attributes', 'dynamodb:LeadingKeys', 'dynamodb:Query', 'dynamodb:Select']);
  assert.ok(policy.includes('SPECIFIC_ATTRIBUTES'));
  assert.ok(policy.includes('DiscordOwnerId'));
  assert.ok(!policy.includes('OpenAIKey')); assert.ok(!policy.includes('GmailCredentials'));
  assert.ok(!JSON.stringify(resources).includes('DataTraceEnabled'));
});
