// A local vowel sample with pauses and different volumes to exercise all mouth levels.
export function sample(context: AudioContext) {
  const rate = context.sampleRate;
  const syllables = [[700, 1200], [320, 2200], [450, 900], [500, 1800], [550, 1050]];
  const buffer = context.createBuffer(1, Math.round(rate * 2.5), rate);
  const samples = buffer.getChannelData(0);
  for (let i = 0; i < samples.length; i++) {
    const t = i / rate;
    const [first, second] = syllables[Math.floor(t / 0.5)]!;
    const phase = t % 0.5;
    if (phase > 0.38) continue;
    const envelope = Math.min(1, phase / 0.04, (0.38 - phase) / 0.13);
    const pitch = 210 + 30 * Math.sin(6 * t);
    const wave = (hz: number) => Math.sin(2 * Math.PI * hz * t);
    samples[i] = envelope * (wave(pitch) * 0.15 + wave(first!) * 0.08 + wave(second!) * 0.04);
  }
  return buffer;
}
