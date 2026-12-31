import { App } from 'aws-cdk-lib';
import { BotStack } from '../infra/bot-stack.js';
import { TheiaStack } from '../infra/theia-stack.js';
// Direct CDK library synthesis: no CLI account lookup, AWS SDK call or deployment.
const app = new App({ outdir: 'cdk.out', analyticsReporting: false });
new BotStack(app, 'GaaSifyBot');
new TheiaStack(app, 'Theia');
const assembly = app.synth();
console.log(`Synthesized ${assembly.stacks.length} stack locally to cdk.out (not deployed).`);
