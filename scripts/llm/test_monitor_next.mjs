import test from 'node:test';
import assert from 'node:assert/strict';
import {inspect, validateManifest} from './monitor-next-experiment.mjs';

test('a post-completion notebook display traceback does not erase saved training', () => {
  const result = inspect('NEXT_RUN_SAVED {"status":"boundary_complete_AI_review_pending","supervised_tokens":25001000}\nTraceback (most recent call last)');
  assert.equal(result.terminal, true);
  assert.equal(result.saved.supervised_tokens, 25001000);
});
test('a transient browser-free log has no invented training result', () => {
  assert.equal(inspect('Loading...').terminal, false);
  assert.equal(inspect('step   120/1000  loss 4.32 lr 1e-4 / target_tokens=150000').supervised_tokens, 150000);
});
test('benchmark updates are never counted as trained model progress', () => {
  const result = inspect('step 100/204  loss 5.1 lr 1e-4 / target_tokens=150000');
  assert.equal(result.phase_hint, 'benchmarking');
  assert.equal(result.supervised_tokens, null);
  assert.equal(result.benchmark_step, 100);
});
test('a terminal platform run with no logs triggers artifact recovery, never success', () => {
  for (const status of ['COMPLETE', 'ERROR', 'CANCEL_ACKNOWLEDGED']) {
    const result = inspect('Output 0 B', status);
    assert.equal(result.terminal, true);
    assert.equal(result.saved, undefined);
    assert.equal(result.supervised_tokens, null);
  }
  assert.equal(inspect('Output 0 B', 'RUNNING').terminal, false);
  assert.equal(inspect('step 100/204  loss 5.1 lr 1e-4 / target_tokens=150000', 'ERROR').terminal, true);
});
test('recovery refuses another plan or arbitrary output path', () => {
  const manifest = {plan_sha256: 'p', latest_checkpoint: {path: 'next-run/foundation/ckpt-t25001000.pt', sha256: 'a'.repeat(64), bytes: 1000}};
  assert.equal(validateManifest(manifest, 'p').bytes, 1000);
  assert.throws(() => validateManifest(manifest, 'wrong'));
  manifest.latest_checkpoint.path = '../somewhere/model.pt';
  assert.throws(() => validateManifest(manifest, 'p'));
});
