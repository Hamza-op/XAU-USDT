import { SignalType } from '../types/terminal';

/**
 * Zero-Latency Web Audio API Sniper Synthesizer (<5ms).
 * Generates distinct directional audio cues without external audio files or decode overhead,
 * allowing traders to keep their eyes and cursor locked on TradeRoyale's execution buttons.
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

  public playSignal(type: SignalType): void {
    if (!this.enabled || type === 'NEUTRAL') return;
    const nowMs = Date.now();
    const last = this.lastPlayedAt[type] || 0;
    if (nowMs - last < this.cooldownMs) return;
    this.lastPlayedAt[type] = nowMs;

    if (!this.ctx) {
      this.unlock();
    }
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return;

    const t0 = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);

    if (type === 'LONG') {
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(880, t0);
      osc.frequency.setValueAtTime(1320, t0 + 0.045);
      gain.gain.setValueAtTime(0.001, t0);
      gain.gain.exponentialRampToValueAtTime(0.14, t0 + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.11);
      osc.start(t0);
      osc.stop(t0 + 0.12);
    } else if (type === 'SHORT') {
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(660, t0);
      osc.frequency.setValueAtTime(440, t0 + 0.045);
      gain.gain.setValueAtTime(0.001, t0);
      gain.gain.exponentialRampToValueAtTime(0.14, t0 + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.11);
      osc.start(t0);
      osc.stop(t0 + 0.12);
    } else if (type === 'TAKE_PROFIT') {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(1046.5, t0);
      gain.gain.setValueAtTime(0.001, t0);
      gain.gain.exponentialRampToValueAtTime(0.11, t0 + 0.01);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.09);
      osc.start(t0);
      osc.stop(t0 + 0.1);
    } else if (type === 'FAKEOUT') {
      osc.type = 'sine';
      osc.frequency.setValueAtTime(190, t0);
      osc.frequency.exponentialRampToValueAtTime(135, t0 + 0.07);
      gain.gain.setValueAtTime(0.001, t0);
      gain.gain.exponentialRampToValueAtTime(0.09, t0 + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.08);
      osc.start(t0);
      osc.stop(t0 + 0.085);
    }
  }
}
