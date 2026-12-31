// Single-process runner: no sockets/IPC, and individual Node test results stay visible in restricted environments.
import './unit/contracts.test.js';
import './unit/animation.test.js';
import './unit/domain.test.js';
import './unit/discord.test.js';
import './integration/pipeline.test.js';
import './unit/bot-adapters.test.js';
import './unit/infra.test.js';
import './unit/registration-error.test.js';
import './integration/bot.test.js';
import './integration/meals.test.js';
import './integration/theia.test.js';
import './integration/muse.test.js';
import './integration/registry.test.js';
import './integration/x-guard.test.js';
import './integration/muse-speech.test.js';
import './integration/chronicle.test.js';
import './integration/theology.test.js';
import './integration/quests.test.js';
import './integration/talos.test.js';
import './integration/talos-conversation.test.js';
import './integration/speech.test.js';
import './integration/workout.test.js';

import './unit/bot-visibility.test.js';
