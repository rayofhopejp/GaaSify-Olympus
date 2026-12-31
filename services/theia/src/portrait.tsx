import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { portraits, scorePortrait } from '@gaasify/contracts/expressions';
import type { Portrait } from '@gaasify/contracts/expressions';
import { loadAtlas, paintAtlas, play, renderer } from '../../../packages/animation/src/browser.js';
import { label, Motion, size, still } from '../../../packages/animation/src/motion.js';
import type { Pose } from '../../../packages/animation/src/motion.js';
import type { Score } from './model.js';

const preference = 'theia.motion';
const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
let enabled = true;
try { enabled = localStorage.getItem(preference) !== 'off'; } catch { /* Private browsing may block storage. */ }
const listeners = new Set<() => void>();
function notify() {
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  reduced.addEventListener('change', listener);
  return () => {
    listeners.delete(listener);
    reduced.removeEventListener('change', listener);
  };
}
export const useMotion = () => useSyncExternalStore(subscribe, () => enabled && !reduced.matches);

export function MotionSetting() {
  const active = useMotion();
  return <label className="check">
    <input type="checkbox" checked={active} disabled={reduced.matches} onChange={event => {
      enabled = event.target.checked;
      try { localStorage.setItem(preference, enabled ? 'on' : 'off'); } catch { /* Keep the in-memory choice. */ }
      notify();
    }} />
    {reduced.matches ? '端末の設定でアニメーションを停止中' : 'GaaSifyちゃんのアニメーション（このブラウザ）'}
  </label>;
}

export function ScoreIcon({ score }: { score: Score }) {
  const name = scorePortrait(score.outcome, score.points);
  return <img src={'/img/' + name + '.png'} alt={portraits[name]} width={40} height={40} loading="lazy" />;
}

export function Goddess({ expression, score, level }: {
  expression?: Pose | Portrait | undefined; score?: Score | undefined; level?: () => number | undefined;
}) {
  const name = expression ?? (score ? scorePortrait(score.outcome, score.points) : 'idle');
  const pose: Pose = name === 'angry' ? 'review' : name === 'gaasify' ? 'normal' : name;
  const active = useMotion();
  const ref = useRef<HTMLCanvasElement>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const canvas = ref.current!;
    const context = canvas.getContext('2d');
    if (!context) return;
    let drawn = '';
    const view = renderer(loadAtlas, (image, frame) => {
      const key = frame.pose + frame.eyes + frame.mouth;
      if (drawn !== key) {
        paintAtlas(context, image, frame);
        drawn = key;
        setReady(true);
      }
      // Keep breathing visible even when the 240px frame is scaled down on mobile.
      canvas.style.transform = 'translateY(' + frame.y * 2 + 'px)';
    }, () => setReady(false));
    view.show(still(pose));
    let stop: (() => void) | undefined;
    const observer = active ? new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting && !stop) stop = play(new Motion(pose), view.show, level);
      if (!entry?.isIntersecting && stop) {
        stop();
        stop = undefined;
      }
    }) : undefined;
    observer?.observe(canvas);
    return () => {
      observer?.disconnect();
      stop?.();
      view.dispose();
    };
  }, [pose, active, level]);
  const fallback = ['idle', 'happy', 'thinking', 'encourage'].includes(pose) ? pose : pose === 'review' ? 'angry' : 'gaasify';
  return <span className="goddess" role="img" aria-label={'GaaSifyちゃん・' + label(pose)} data-pose={pose}>
    {!ready && <img src={'/img/' + fallback + '.png'} alt="" />}
    <canvas ref={ref} width={size} height={size} aria-hidden="true" />
  </span>;
}
