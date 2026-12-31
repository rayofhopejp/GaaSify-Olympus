import { CfnCondition, Fn, Stack, CfnParameter, CfnOutput, Duration, RemovalPolicy } from 'aws-cdk-lib';
import type { StackProps } from 'aws-cdk-lib';
import type { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as sources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as apigateway from 'aws-cdk-lib/aws-apigatewayv2';
import * as integrations from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ses from 'aws-cdk-lib/aws-ses';
import * as sesActions from 'aws-cdk-lib/aws-ses-actions';
import * as route53 from 'aws-cdk-lib/aws-route53';
import { fileURLToPath } from 'node:url';

export class BotStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);
    const parameter = (name: string, pattern = '^\\d{17,24}$') => new CfnParameter(this, name, { type: 'String', allowedPattern: pattern });
    const owner = parameter('DiscordOwnerId');
    const xId = new CfnParameter(this, 'XGuardUserId', { type: 'String', default: '', allowedPattern: '^$|^[1-9][0-9]{0,19}$' });
    const xName = new CfnParameter(this, 'XGuardUsername', { type: 'String', default: '', allowedPattern: '^$|^[A-Za-z0-9_]{1,15}$' });
    new CfnOutput(this, 'XGuardAccount', { value: Fn.join(':', [xId.valueAsString, xName.valueAsString]), exportName: 'GaaSifyBot-XGuardAccount' });
    const guild = parameter('DiscordGuildId');
    const channel = parameter('DiscordChannelId');
    const app = parameter('DiscordApplicationId');
    const publicKey = parameter('DiscordPublicKey', '^[a-fA-F0-9]{64}$');
    const table = new dynamodb.Table(this, 'State', { partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING }, billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED, removalPolicy: RemovalPolicy.RETAIN,
      stream: dynamodb.StreamViewType.KEYS_ONLY });
    const dead = new sqs.Queue(this, 'DeadLetters', { encryption: sqs.QueueEncryption.SQS_MANAGED, retentionPeriod: Duration.days(14) });
    const queue = new sqs.Queue(this, 'Jobs', { encryption: sqs.QueueEncryption.SQS_MANAGED, retentionPeriod: Duration.days(14),
      visibilityTimeout: Duration.minutes(18), deadLetterQueue: { queue: dead, maxReceiveCount: 5 } });
    const commandDead = new sqs.Queue(this, 'CommandDeadLetters', { encryption: sqs.QueueEncryption.SQS_MANAGED,
      retentionPeriod: Duration.minutes(15) });
    const commands = new sqs.Queue(this, 'Commands', { encryption: sqs.QueueEncryption.SQS_MANAGED,
      retentionPeriod: Duration.minutes(15), visibilityTimeout: Duration.minutes(6),
      deadLetterQueue: { queue: commandDead, maxReceiveCount: 3 } });
    const makeSecret = (name: string, template: Record<string, string>) => new secretsmanager.Secret(this, name, {
      generateSecretString: { secretStringTemplate: JSON.stringify(template), generateStringKey: 'generatedSeed', excludePunctuation: true },
      removalPolicy: RemovalPolicy.RETAIN });
    const openai = makeSecret('OpenAIKey', { apiKey: '' });
    const discord = makeSecret('DiscordToken', { token: '' });
    const xClient = makeSecret('XGuardClient', { clientId: '', clientSecret: '' });
    const xTokens = makeSecret('XGuardTokens', {});
    for (const [name, secret] of Object.entries({ XGuardClient: xClient, XGuardTokens: xTokens })) {
      new CfnOutput(this, name + 'SecretArn', { value: secret.secretArn, exportName: 'GaaSifyBot-' + name });
    }
    const shortcut = new secretsmanager.Secret(this, 'ShortcutToken', { generateSecretString: {
      secretStringTemplate: '{}', generateStringKey: 'token', passwordLength: 48, excludePunctuation: true }, removalPolicy: RemovalPolicy.RETAIN });
    const domain = parameter('InboundDomain', '^[a-zA-Z0-9-]+(\\.[a-zA-Z0-9-]+)+$').valueAsString;
    const hostedZoneId = parameter('HostedZoneId', '^Z[A-Z0-9]+$').valueAsString;
    const recipient = `gaasify@${domain}`;
    const theiaUrl = new CfnParameter(this, 'TheiaUrl', { type: 'String', default: '',
      allowedPattern: '^$|^https://[a-z0-9.-]+/?$', description: 'Optional public Theia origin for Slack report illustrations' });
    const announcements = new CfnParameter(this, 'SpeechTableName', { type: 'String', default: '',
      allowedPattern: '|[a-zA-Z0-9_.-]{3,255}' });
    const enabled = new CfnCondition(this, 'AnnouncementsEnabled', { expression: Fn.conditionNot(Fn.conditionEquals(announcements.valueAsString, '')) });
    const base = { RECIPIENT: recipient, TABLE_NAME: table.tableName, QUEUE_URL: queue.queueUrl, COMMAND_QUEUE_URL: commands.queueUrl, DISCORD_OWNER_ID: owner.valueAsString,
      DISCORD_GUILD_ID: guild.valueAsString, DISCORD_CHANNEL_ID: channel.valueAsString, DISCORD_APPLICATION_ID: app.valueAsString };
    const code = lambda.Code.fromAsset(fileURLToPath(new URL('../.build/bot', import.meta.url)));
    const fn = (name: string, handler: string, environment: Record<string, string>, timeout: number) => new lambda.Function(this, name, {
      runtime: lambda.Runtime.NODEJS_22_X, handler: `handlers.${handler}`, code,
      memorySize: 512, timeout: Duration.seconds(timeout), environment: { ...base, ...environment, ...(environment.DISCORD_SECRET_ARN ? { THEIA_URL: theiaUrl.valueAsString } : {}) },
      logGroup: new logs.LogGroup(this, `${name}Logs`, { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY }),
    });
    const http = fn('Http', 'http', { DISCORD_PUBLIC_KEY: publicKey.valueAsString, SHORTCUT_SECRET_ARN: shortcut.secretArn }, 10);
    queue.grantSendMessages(http); commands.grantSendMessages(http); shortcut.grantRead(http);
    http.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:Query'], resources: [table.tableArn], conditions: {
        'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': [owner.valueAsString], 'dynamodb:Attributes': ['pk', 'sk', 'value'] },
        StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
      },
    }));
    const identity = new ses.CfnEmailIdentity(this, 'InboundIdentity', { emailIdentity: domain });
    const dkim = [
      [identity.attrDkimDnsTokenName1, identity.attrDkimDnsTokenValue1],
      [identity.attrDkimDnsTokenName2, identity.attrDkimDnsTokenValue2],
      [identity.attrDkimDnsTokenName3, identity.attrDkimDnsTokenValue3],
    ];
    dkim.forEach(([name, value], index) => new route53.CfnRecordSet(this, `Dkim${index}`, {
      hostedZoneId, name: name!, type: 'CNAME', ttl: '300', resourceRecords: [value!],
    }));
    const inbox = new s3.Bucket(this, 'Inbox', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL, encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true, removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [{ expiration: Duration.days(7) }],
    });
    const receive = fn('Receive', 'receive', {}, 30);
    queue.grantSendMessages(receive);
    const rules = new ses.ReceiptRuleSet(this, 'InboundRules', { receiptRuleSetName: 'GaaSifyInbound' });
    const rule = rules.addRule('ForwardedMail', {
      recipients: [recipient], scanEnabled: true, enabled: true, tlsPolicy: ses.TlsPolicy.REQUIRE,
      actions: [new sesActions.S3({ bucket: inbox as s3.IBucket, objectKeyPrefix: 'mail/' }),
        new sesActions.Lambda({ function: receive })],
    });
    rule.node.addDependency(identity);
    new CfnOutput(this, 'InboxBucket', { value: inbox.bucketName });
    new CfnOutput(this, 'Recipient', { value: recipient });
    new CfnOutput(this, 'RuleSet', { value: rules.receiptRuleSetName });
    const worker = fn('Worker', 'worker', { INBOX_BUCKET: inbox.bucketName, OPENAI_SECRET_ARN: openai.secretArn,
      DISCORD_SECRET_ARN: discord.secretArn }, 180);
    inbox.grantRead(worker, 'mail/*');
    const delivery = fn('Delivery', 'delivery', { DISCORD_SECRET_ARN: discord.secretArn, OPENAI_SECRET_ARN: openai.secretArn }, 180);
    openai.grantRead(delivery);
    table.grantReadWriteData(delivery);
    discord.grantRead(delivery);
    new events.Rule(this, 'RetryNotifications', { schedule: events.Schedule.rate(Duration.minutes(1)),
      targets: [new targets.LambdaFunction(delivery)] });
    const guard = fn('XGuard', 'xGuard', { X_CLIENT_ARN: xClient.secretArn, X_TOKENS_ARN: xTokens.secretArn,
      X_USER_ID: xId.valueAsString, X_USERNAME: xName.valueAsString,
      OPENAI_SECRET_ARN: openai.secretArn, DISCORD_SECRET_ARN: discord.secretArn }, 50);
    for (const secret of [openai, discord, xClient, xTokens]) secret.grantRead(guard);
    guard.addToRolePolicy(new iam.PolicyStatement({ actions: ['secretsmanager:PutSecretValue'], resources: [xTokens.secretArn] }));
    guard.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:ConditionCheckItem', 'dynamodb:PutItem', 'dynamodb:DeleteItem'],
      resources: [table.tableArn], conditions: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': [owner.valueAsString] } },
    }));
    new events.Rule(this, 'CheckXGuard', { schedule: events.Schedule.rate(Duration.minutes(1)),
      targets: [new targets.LambdaFunction(guard, { retryAttempts: 0 })] });
    table.grantReadWriteData(worker); openai.grantRead(worker); discord.grantRead(worker);
    worker.addEventSource(new sources.SqsEventSource(queue, { batchSize: 1, maxConcurrency: 2, reportBatchItemFailures: true }));
    const control = fn('Control', 'worker', { DISCORD_SECRET_ARN: discord.secretArn, OPENAI_SECRET_ARN: openai.secretArn }, 60);
    openai.grantRead(control);
    table.grantReadWriteData(control); discord.grantRead(control);
    for (const sender of [worker, delivery, control]) {
      sender.addEnvironment('SPEECH_TABLE', announcements.valueAsString);
      const policy = new iam.Policy(this, sender.node.id + 'SpeechPolicy', { statements: [new iam.PolicyStatement({
        actions: ['dynamodb:Query', 'dynamodb:GetItem', 'dynamodb:PutItem'],
        resources: [this.formatArn({ service: 'dynamodb', resource: 'table', resourceName: announcements.valueAsString })],
        conditions: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['announcements'] } },
      })] });
      policy.attachToRole(sender.role!);
      (policy.node.defaultChild as iam.CfnPolicy).cfnOptions.condition = enabled;
    }
    control.addEventSource(new sources.SqsEventSource(commands, { batchSize: 1, maxConcurrency: 2, reportBatchItemFailures: true }));
    const api = new apigateway.HttpApi(this, 'API', { createDefaultStage: false });
    const stage = new apigateway.HttpStage(this, 'Stage', { httpApi: api, stageName: '$default', autoDeploy: true,
      throttle: { rateLimit: 5, burstLimit: 10 } });
    api.addRoutes({ path: '/discord/interactions', methods: [apigateway.HttpMethod.POST], integration: new integrations.HttpLambdaIntegration('DiscordRoute', http) });
    api.addRoutes({ path: '/shortcuts/events', methods: [apigateway.HttpMethod.POST], integration: new integrations.HttpLambdaIntegration('ShortcutRoute', http) });
    new cloudwatch.Alarm(this, 'DeadLettersAlarm', { metric: dead.metricApproximateNumberOfMessagesVisible(), threshold: 1,
      evaluationPeriods: 1, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING });

    new cloudwatch.Alarm(this, 'CommandFailures', { metric: commandDead.metricApproximateNumberOfMessagesVisible(), threshold: 1,
      evaluationPeriods: 1, treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING });
    new CfnOutput(this, 'Endpoint', { value: stage.url });
    for (const [name, secret] of Object.entries({ OpenAI: openai, Discord: discord, Shortcut: shortcut })) {
      new CfnOutput(this, `${name}SecretArn`, { value: secret.secretArn });
    }
    new CfnOutput(this, 'TableName', { value: table.tableName });
    new CfnOutput(this, 'RegistryStream', { value: table.tableStreamArn!, exportName: 'GaaSifyBot-RegistryStream' });
  }
}
