import { CfnCondition, Fn, CfnOutput, CfnParameter, Duration, RemovalPolicy, Stack } from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import type { Construct } from 'constructs';
import { fileURLToPath } from 'node:url';

export class TheiaStack extends Stack {
  constructor(scope: Construct, id: string) {
    super(scope, id);
    const table = new CfnParameter(this, 'TableName', { type: 'String', allowedPattern: '[a-zA-Z0-9_.-]{3,255}' });
    const owner = new CfnParameter(this, 'DiscordOwnerId', { type: 'String', allowedPattern: '[0-9]{17,24}' });
    const openai = new CfnParameter(this, 'OpenAISecretArn', { type: 'String',
      allowedPattern: 'arn:aws:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[a-zA-Z0-9/_+=.@-]+' });
    const voice = new CfnParameter(this, 'ElevenLabsSecretArn', { type: 'String', default: '',
      allowedPattern: '|arn:aws:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[a-zA-Z0-9/_+=.@-]+' });
    const voiceEnabled = new CfnCondition(this, 'VoiceEnabled', { expression: Fn.conditionNot(Fn.conditionEquals(voice.valueAsString, '')) });
    const cache = new dynamodb.Table(this, 'SpeechCache', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING }, sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST, timeToLiveAttribute: 'ttl', removalPolicy: RemovalPolicy.DESTROY,
    });
    const pool = new cognito.UserPool(this, 'Owner', {
      selfSignUpEnabled: false, signInAliases: { username: true }, accountRecovery: cognito.AccountRecovery.NONE,
      passwordPolicy: { minLength: 16, requireDigits: true, requireSymbols: true, requireUppercase: true, requireLowercase: true },
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const client = pool.addClient('Browser', {
      authFlows: { adminUserPassword: true }, preventUserExistenceErrors: true, disableOAuth: true,
    });
    const sessions = new dynamodb.Table(this, 'Sessions', {
      timeToLiveAttribute: 'ttl',
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING }, sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST, removalPolicy: RemovalPolicy.DESTROY,
    });
    const fn = new lambda.Function(this, 'Theia', {
      runtime: lambda.Runtime.NODEJS_22_X, handler: 'lambda.handler', memorySize: 512, timeout: Duration.seconds(30),
      code: lambda.Code.fromAsset(fileURLToPath(new URL('../.build/theia', import.meta.url))),
      logGroup: new logs.LogGroup(this, 'Logs', { retention: logs.RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY }),
      environment: { TTS_SECRET_ARN: voice.valueAsString, TTS_TABLE: cache.tableName, OWNER_ID: owner.valueAsString, TABLE_NAME: table.valueAsString, AUTH_TABLE: sessions.tableName,
        POOL_ID: pool.userPoolId, CLIENT_ID: client.userPoolClientId, OPENAI_SECRET_ARN: openai.valueAsString },
    });
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['cognito-idp:AdminInitiateAuth'], resources: [pool.userPoolArn] }));
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['secretsmanager:GetSecretValue'], resources: [openai.valueAsString] }));
    cache.grant(fn, 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:ConditionCheckItem');
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['secretsmanager:GetSecretValue'],
      resources: [Fn.conditionIf(voiceEnabled.logicalId, voice.valueAsString, openai.valueAsString).toString()] }));
    fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:DeleteItem'], resources: [cache.tableArn],
      conditions: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['announcements'] } },
    }));
    new CfnOutput(this, 'SpeechTableName', { value: cache.tableName });
    sessions.grantReadWriteData(fn);
    fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:PutItem', 'dynamodb:ConditionCheckItem'],
      resources: [this.formatArn({ service: 'dynamodb', resource: 'table', resourceName: table.valueAsString })],
      conditions: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': [owner.valueAsString] } },
    }));
    const url = fn.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });
    const xClient = Fn.importValue('GaaSifyBot-XGuardClient');
    const xTokens = Fn.importValue('GaaSifyBot-XGuardTokens');
    const account = Fn.split(':', Fn.importValue('GaaSifyBot-XGuardAccount'));
    fn.addEnvironment('X_USER_ID', Fn.select(0, account));
    fn.addEnvironment('X_USERNAME', Fn.select(1, account));
    fn.addEnvironment('X_CLIENT_ARN', xClient);
    fn.addEnvironment('X_TOKENS_ARN', xTokens);
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['secretsmanager:GetSecretValue'], resources: [xClient] }));
    fn.addToRolePolicy(new iam.PolicyStatement({ actions: ['secretsmanager:PutSecretValue'], resources: [xTokens] }));
    const stream = Fn.importValue('GaaSifyBot-RegistryStream');
    fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:DescribeStream', 'dynamodb:GetRecords', 'dynamodb:GetShardIterator', 'dynamodb:ListStreams'],
      resources: [stream],
    }));
    new lambda.EventSourceMapping(this, 'RegistryCaptions', {
      target: fn, eventSourceArn: stream, startingPosition: lambda.StartingPosition.TRIM_HORIZON,
      batchSize: 4, retryAttempts: 2, maxBatchingWindow: Duration.seconds(1),
      filters: [lambda.FilterCriteria.filter({ dynamodb: { Keys: { pk: { S: [owner.valueAsString] },
        sk: { S: [{ prefix: 'CAPTION#' }, 'REGISTRYAI', 'REGISTRYWAKE', 'CONFIG'] } } } })],
    });
    new CfnOutput(this, 'TheiaUrl', { value: url.url });
    new CfnOutput(this, 'UserPoolId', { value: pool.userPoolId });
  }
}
