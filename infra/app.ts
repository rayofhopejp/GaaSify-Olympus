import { App } from 'aws-cdk-lib';
import { BotStack } from './bot-stack.js';
const app = new App();
new BotStack(app, 'GaaSifyBot');
