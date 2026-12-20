import hashlib
import importlib.util
import os
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('extension', Path(__file__).with_name('run-foundation-extension.py'))
extension = importlib.util.module_from_spec(spec)
spec.loader.exec_module(extension)


class ExtensionTest(unittest.TestCase):
    def test_select_best_saved_finite_epoch_not_last(self):
        rows = [dict(epoch=1, val=4.0), dict(epoch=2, val=3.5), dict(epoch=3, val=3.8)]
        checkpoints = {f'ckpt-e{i}.pt': {'epoch': i} for i in range(1, 4)}
        row, checkpoint = extension.best_epoch(rows, checkpoints)
        self.assertEqual(row['epoch'], 2)
        self.assertEqual(checkpoint['epoch'], 2)
        with self.assertRaises(ValueError):
            extension.best_epoch([dict(epoch=1, val=float('nan'))], checkpoints)

    def test_inputs_must_match_hash_and_be_unique(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            a = root / 'a'
            a.mkdir()
            (a / 'tok.model').write_bytes(b'tokenizer')
            expected = {'tok.model': hashlib.sha256(b'tokenizer').hexdigest()}
            self.assertEqual(extension.resolve_input(root, expected), a)
            b = root / 'b'
            b.mkdir()
            (b / 'tok.model').write_bytes(b'tokenizer')
            with self.assertRaises(ValueError):
                extension.resolve_input(root, expected)

    def test_successful_exit_without_complete_marker_is_not_completion(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            runner = root / 'fake.py'
            runner.write_text("print('TRAIN_PAUSED')\n")
            result = extension.run_stage(runner, root / 'stage', dict(os.environ), lambda *_: None)
            self.assertFalse(result['complete'])

    def test_finite_failure_marker_rejected_even_with_successful_exit(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            runner = root / 'fake.py'
            runner.write_text("print('TRAIN_NUMERIC_FAILURE step=20')\nprint('TRAIN_COMPLETE')\n")
            with self.assertRaises(RuntimeError):
                extension.run_stage(runner, root / 'stage', dict(os.environ), lambda *_: None)

    def test_checkpoint_hash_checked_before_callback(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            runner = root / 'fake.py'
            digest = hashlib.sha256(b'checkpoint').hexdigest()
            runner.write_text("from pathlib import Path\nPath('ckpt-e1.pt').write_bytes(b'checkpoint')\n"
                              f"print('LOCAL_CHECKPOINT_READY ckpt-e1.pt sha256={digest}')\nprint('TRAIN_COMPLETE')\n")
            checkpoints = []
            result = extension.run_stage(runner, root / 'stage', dict(os.environ), lambda p, h: checkpoints.append((p, h)))
            self.assertTrue(result['complete'])
            self.assertEqual(checkpoints[0][1], digest)


if __name__ == '__main__':
    unittest.main()
