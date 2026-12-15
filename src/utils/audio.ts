import { AlphaRegime, SignalType } from '../types/terminal';

/**
 * Zero-Latency Web Audio API Sniper Synthesizer (<5ms).
 * Generates distinct directional & regime-specific audio cues without external audio files
 * or decode overhead, allowing traders to keep their eyes and cursor locked on execution buttons.
 */
export class AudioSniperEngine {
  private ctx: AudioContext | null = null;
  private enabled: boolean = false;
  private lastPlayedAt: Record<string, number> = {};
  private readonly cooldownMs: number = 1200;

  public isEnabled(): boolean {
    return this.enabled;
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (enabled) {
      this.unlock();
    }
  }

  public unlock(): void {
    if (typeof window === 'undefined') return;
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    if (!this.ctx) {
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
  }

  private schedulePulse(
    ctx: AudioContext,
    wave: OscillatorType,
    freqStart: number,
    freqEnd: number | null,
    startTime: number,
    durationSec: number,
    peakGain: number
  ): void {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = wave;
    osc.frequency.setValueAtTime(freqStart, startTime);
    if (freqEnd !== null && freqEnd !== freqStart) {
      osc.frequency.exponentialRampToValueAtTime(freqEnd, startTime + durationSec);
    }
    gain.gain.setValueAtTime(0.001, startTime);
    gain.gain.exponentialRampToValueAtTime(peakGain, startTime + Math.min(0.008, durationSec * 0.25));
    gain.gain.exponentialRampToValueAtTime(0.001, startTime + durationSec);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(startTime);
    osc.stop(startTime + durationSec + 0.008);
  }

  public playSignal(type: SignalType, regime?: AlphaRegime): void {
    if (!this.enabled || type === 'NEUTRAL') return;
    const nowMs = Date.now();
    const key = regime && regime !== 'NEUTRAL' ? `${type}:${regime}` : type;
    const last = this.lastPlayedAt[key] || 0;
    if (nowMs - last < this.cooldownMs) return;
    this.lastPlayedAt[key] = nowMs;

    if (!this.ctx) {
      this.unlock();
    }
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return;

    const t0 = ctx.currentTime;

    // 1. Crisp double-bell for TAKE_PROFIT / BOOK_FLIP_EXIT / TRAIL_EXIT
    if (
      type === 'TAKE_PROFIT' ||
      regime === 'BOOK_FLIP_EXIT' ||
      regime === 'TRAIL_EXIT'
    ) {
      this.schedulePulse(ctx, 'sine', 1046.5, null, t0, 0.055, 0.13);
      this.schedulePulse(ctx, 'sine', 1567.98, null, t0 + 0.06, 0.085, 0.14);
      return;
    }

    // 2. Distinct triple-tick for counter-trend SWEEP_REVERSAL / BLOWOFF_FADE
    if (
      (type === 'LONG' || type === 'SHORT') &&
      (regime === 'SWEEP_REVERSAL' || regime === 'BLOWOFF_FADE')
    ) {
      const notes = type === 'LONG' ? [784, 987.77, 1174.66] : [987.77, 784, 587.33];
      this.schedulePulse(ctx, 'triangle', notes[0], null, t0, 0.028, 0.13);
      this.schedulePulse(ctx, 'triangle', notes[1], null, t0 + 0.038, 0.028, 0.14);
      this.schedulePulse(ctx, 'triangle', notes[2], null, t0 + 0.076, 0.042, 0.15);
      return;
    }

    // 3. Rising double-chirp for LONG (brighter harmonic for UPSTREAM_LEAD)
    if (type === 'LONG') {
      const f1 = regime === 'UPSTREAM_LEAD' ? 1046.5 : 880;
      const f2 = regime === 'UPSTREAM_LEAD' ? 1567.98 : 1320;
      this.schedulePulse(ctx, 'triangle', f1, f1 * 1.06, t0, 0.045, 0.14);
      this.schedulePulse(ctx, 'triangle', f2, f2 * 1.05, t0 + 0.052, 0.062, 0.15);
      return;
    }

    // 4. Falling double-chirp for SHORT (sharper pitch for UPSTREAM_LEAD)
    if (type === 'SHORT') {
      const f1 = regime === 'UPSTREAM_LEAD' ? 784 : 660;
      const f2 = regime === 'UPSTREAM_LEAD' ? 523.25 : 440;
      this.schedulePulse(ctx, 'triangle', f1, f1 * 0.94, t0, 0.045, 0.14);
      this.schedulePulse(ctx, 'triangle', f2, f2 * 0.95, t0 + 0.052, 0.062, 0.15);
      return;
    }

    // 5. Low dull warning thud for FAKEOUT
    if (type === 'FAKEOUT') {
      this.schedulePulse(ctx, 'sine', 190, 135, t0, 0.075, 0.09);
    }
  }
}
