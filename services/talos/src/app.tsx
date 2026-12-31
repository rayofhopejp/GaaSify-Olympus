import { createRoot } from 'react-dom/client';
import { useVoice } from '../../speech/src/controls.js';
import { Simulator } from './simulator.js';

declare const __TALOS_REMOTE__: boolean;

function App() {
  const audio = useVoice('talos');
  return <Simulator remote={__TALOS_REMOTE__} audio={audio} />;
}

createRoot(document.getElementById('root')!).render(<App />);
