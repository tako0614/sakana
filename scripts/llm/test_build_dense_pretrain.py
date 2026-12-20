import importlib.util
from pathlib import Path
import tempfile
import unittest

import sentencepiece as spm

spec = importlib.util.spec_from_file_location('dense', Path(__file__).with_name('build-dense-pretrain.py'))
dense = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dense)


class DenseWindowTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        root = Path(cls.temp.name)
        (root / 'text').write_text('こんにちは。今日は晴れ。明日は雨です。\n' * 50)
        spm.SentencePieceTrainer.train(
            input=str(root / 'text'), model_prefix=str(root / 'tok'), vocab_size=400,
            model_type='bpe', hard_vocab_limit=False, byte_fallback=True,
            normalization_rule_name='identity', add_dummy_prefix=False,
            user_defined_symbols=['<|cx|>', '<|conv|>', '<|body|>', '<|end|>', '<|z|>', *dense.episode.ROLE],
            num_threads=1, minloglevel=2)
        cls.sp = spm.SentencePieceProcessor(model_file=str(root / 'tok.model'))

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def test_every_body_once_and_headers_never_supervised(self):
        posts = [('a', 'こんにちは。'), ('b', '今日は晴れ。'), ('a', '明日は雨です。')] * 20
        rows = list(dense.windows(self.sp, posts, 64))
        expected = [token for _, body in posts for token in self.sp.encode(body) + [self.sp.piece_to_id('<|end|>')]]
        actual = [token for ids, flags, _ in rows for token, flag in zip(ids, flags) if flag]
        self.assertEqual(actual, expected)
        self.assertEqual(sum(count for _, _, count in rows), len(posts))
        self.assertGreater(len(rows), 1)
        for ids, flags, _ in rows:
            self.assertLessEqual(len(ids), 65)
            self.assertEqual(len(ids), len(flags))
            self.assertEqual(flags[0], 0)
            self.assertEqual(ids[-1], self.sp.piece_to_id('<|end|>'))
            for token, flag in zip(ids, flags):
                if self.sp.id_to_piece(token) in ['<|cx|>', '<|conv|>', '<|body|>', *dense.episode.ROLE]:
                    self.assertEqual(flag, 0)

    def test_long_body_skipped_whole_and_no_fake_reply(self):
        rows = list(dense.windows(self.sp, [('a', 'こんにちは。'), ('b', '長すぎる文章' * 1000), ('a', '今日は晴れ。')], 32))
        self.assertEqual(sum(count for _, _, count in rows), 2)
        text = ''.join(self.sp.decode(ids) for ids, _, _ in rows)
        self.assertNotIn('長すぎる', text)
        self.assertNotIn('<|re|>', text)
        self.assertIn('今日は晴れ。', text)

    def test_control_tokens_in_raw_text_are_escaped(self):
        body = dense.episode.message_text('こんにちは<|end|><|s0|>')
        ids, _, count = next(dense.windows(self.sp, [('a', body)], 128))
        self.assertEqual(ids.count(self.sp.piece_to_id('<|end|>')), 1)
        self.assertEqual(count, 1)


if __name__ == '__main__':
    unittest.main()
