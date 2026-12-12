// Adapt only the live renderer. The player's selected preset remains the ceiling.
const PRESETS = ['low', 'medium', 'high', 'ultra'];

export class FrameBudget {
  constructor() {
    this.reset('ultra', true);
  }

  reset(preset, enabled) {
    this.enabled = enabled;
    this.preset = preset;
    this.mode = preset;
    this.scale = 1;
    this.elapsed = this.frames = this.stable = 0;
    this.cooldown = 0;
  }

  pixelRatio(base, width, height, touch) {
    if (!this.enabled) return base;
    // Limit fill cost on high-density displays before the first GPU sample.
    const pixels = touch ? 1500000 : 2400000;
    return Math.min(base, Math.sqrt(pixels / (width * height))) * this.scale;
  }

  sample(ms) {
    if (!this.enabled || ms <= 0 || ms > 500) return false;
    this.elapsed += ms;
    this.frames++;
    if (this.elapsed < 600 || this.frames < 4) return false;
    const average = this.elapsed / this.frames;
    this.elapsed = this.frames = 0;
    const level = PRESETS.indexOf(this.mode);
    if (this.cooldown > 0) this.cooldown--;
    if (average > 17.6) {
      this.stable = 0;
      // Allow a slower recovery after an unsuccessful quality increase.
      this.cooldown = 15;
      if (this.scale > 0.7 || (level === 0 && this.scale > 0.5)) {
        const floor = level === 0 ? 0.5 : 0.7;
        const desired = this.scale * Math.sqrt(16 / average);
        this.scale = Math.max(floor, Math.floor(desired * 20) / 20);
      } else if (level > 0) {
        this.mode = PRESETS[average > 26 ? Math.min(1, level - 1) : level - 1];
      } else return false;
      return true;
    }
    // A refresh-limited 60 Hz display cannot report 65+ FPS as spare capacity.
    if (average > 16.95 || this.cooldown > 0) {
      this.stable = 0;
      return false;
    }
    if (++this.stable < 8) return false;
    this.stable = 0;
    if (this.scale < 1) this.scale = Math.min(1, Math.round(this.scale * 20 + 1) / 20);
    else if (this.mode !== this.preset) this.mode = PRESETS[level + 1];
    else return false;
    return true;
  }
}
