import test from 'node:test';
import assert from 'node:assert/strict';
import { FrameBudget } from '../js/frame-budget.js';

function run(budget, fps, seconds) {
  for (let i = 0; i < fps * seconds; i++) budget.sample(1000 / fps);
}

test('a sustained slowdown scales all presets, including direct rendering', () => {
  const budget = new FrameBudget();
  for (const preset of ['low', 'medium', 'high', 'ultra']) {
    budget.reset(preset, true);
    run(budget, 30, 6);
    assert.equal(budget.scale, 0.5);
    assert.equal(budget.mode, 'low');
    assert.equal(budget.preset, preset);
  }
});

test('a 60 Hz display can recover resolution and the selected preset', () => {
  const budget = new FrameBudget();
  budget.reset('high', true);
  run(budget, 24, 6);
  run(budget, 60, 90);
  assert.equal(budget.scale, 1);
  assert.equal(budget.mode, 'high');
});

test('manual quality bypasses adaptation and pixel caps', () => {
  const budget = new FrameBudget();
  budget.reset('medium', false);
  run(budget, 15, 6);
  assert.equal(budget.mode, 'medium');
  assert.equal(budget.pixelRatio(1.25, 3840, 2160, false), 1.25);
});

test('high density displays have a bounded initial buffer and long pauses are ignored', () => {
  const budget = new FrameBudget();
  for (const touch of [true, false]) {
    const ratio = budget.pixelRatio(1.2, 2560, 1440, touch);
    assert.ok(Math.round(2560 * 1440 * ratio ** 2) <= (touch ? 1500000 : 2400000));
  }
  run(budget, 60, 2);
  budget.sample(2000);
  run(budget, 60, 2);
  assert.equal(budget.scale, 1);
});
