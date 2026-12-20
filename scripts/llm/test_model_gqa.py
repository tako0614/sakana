"""GQA の数値・因果性・KV cache と旧 MHA checkpoint の互換性。"""

import io
import sys
import unittest
from pathlib import Path

import torch
import torch.nn.functional as F

sys.path.insert(0, str(Path(__file__).parent))
from model import Attention, Config, MicroLM, apply_rope, rope_cache  # noqa: E402


class GQATest(unittest.TestCase):
    def setUp(self):
        torch.manual_seed(3)
        torch.set_num_threads(1)

    @staticmethod
    def small(**overrides):
        values = dict(vocab_size=31, n_layers=2, d_model=32, n_heads=4,
                      n_kv_heads=2, ffn_dim=48, context=16, dropout=0.0,
                      attn_dropout=0.0, qk_norm=True, ple=False)
        values.update(overrides)
        return Config(**values)

    def test_gqa_matches_explicit_repeat_forward_and_backward(self):
        cfg = self.small()
        attn = Attention(cfg).eval()
        cos, sin = rope_cache(cfg.context, cfg.d_head, torch.device("cpu"))
        x = torch.randn(2, 5, cfg.d_model, requires_grad=True)
        actual = attn(x, cos, sin)
        actual.square().mean().backward()
        actual_grads = {name: param.grad.clone() for name, param in attn.named_parameters()}
        input_grad = x.grad.clone()

        attn.zero_grad(set_to_none=True)
        x2 = x.detach().clone().requires_grad_()
        q, k, v = attn.qkv(x2).split((cfg.d_model, cfg.kv_heads * cfg.d_head,
                                     cfg.kv_heads * cfg.d_head), dim=-1)
        q = q.reshape(2, 5, cfg.n_heads, cfg.d_head).transpose(1, 2)
        k = k.reshape(2, 5, cfg.kv_heads, cfg.d_head).transpose(1, 2)
        v = v.reshape(2, 5, cfg.kv_heads, cfg.d_head).transpose(1, 2)
        q = apply_rope(attn.qn(q).type_as(v), cos, sin)
        k = apply_rope(attn.kn(k).type_as(v), cos, sin)
        repeats = cfg.n_heads // cfg.kv_heads
        ref = F.scaled_dot_product_attention(q, k.repeat_interleave(repeats, dim=1),
                                             v.repeat_interleave(repeats, dim=1),
                                             is_causal=True)
        ref = attn.proj(ref.transpose(1, 2).contiguous().reshape(2, 5, cfg.d_model))
        ref.square().mean().backward()

        torch.testing.assert_close(actual, ref, rtol=1e-5, atol=1e-6)
        torch.testing.assert_close(input_grad, x2.grad, rtol=1e-5, atol=1e-6)
        for name, param in attn.named_parameters():
            torch.testing.assert_close(actual_grads[name], param.grad,
                                       rtol=1e-5, atol=1e-6, msg=name)

    def test_repeat_backend_matches_native_and_keeps_compact_cache(self):
        native = MicroLM(self.small(gqa_backend="native")).eval()
        repeated = MicroLM(self.small(gqa_backend="repeat")).eval()
        repeated.load_state_dict(native.state_dict())
        ids = torch.randint(native.cfg.vocab_size, (2, 8))
        a, _ = native(ids[:, :6], caches=[(None, None)] * native.cfg.n_layers)
        b, _ = repeated(ids[:, :6], caches=[(None, None)] * repeated.cfg.n_layers)
        torch.testing.assert_close(a, b, rtol=1e-5, atol=1e-6)
        native_cache = [block.attn.last_cache for block in native.blocks]
        repeat_cache = [block.attn.last_cache for block in repeated.blocks]
        self.assertEqual(repeat_cache[0][0].shape[1], native.cfg.kv_heads)
        a_next, _ = native(ids[:, 6:7], caches=native_cache, offset=6)
        b_next, _ = repeated(ids[:, 6:7], caches=repeat_cache, offset=6)
        torch.testing.assert_close(a_next, b_next, rtol=1e-5, atol=1e-6)

        native.zero_grad(set_to_none=True)
        repeated.zero_grad(set_to_none=True)
        _, a_loss = native(ids, ids)
        _, b_loss = repeated(ids, ids)
        torch.testing.assert_close(a_loss, b_loss, rtol=1e-5, atol=1e-6)
        a_loss.backward()
        b_loss.backward()
        for (name, left), (_, right) in zip(native.named_parameters(), repeated.named_parameters()):
            torch.testing.assert_close(left.grad, right.grad, rtol=1e-5, atol=1e-6, msg=name)

    def test_prefill_cached_decode_and_chunked_causality(self):
        for kv_heads in (2, 4):
            with self.subTest(kv_heads=kv_heads):
                cfg = self.small(n_kv_heads=kv_heads)
                model = MicroLM(cfg).eval()
                ids = torch.randint(cfg.vocab_size, (2, 9))
                prefix, _ = model(ids[:, :4], caches=[(None, None)] * cfg.n_layers)
                full, _ = model(ids[:, :4])
                torch.testing.assert_close(prefix, full, rtol=1e-5, atol=1e-6)
                caches = [block.attn.last_cache for block in model.blocks]
                self.assertEqual(caches[0][0].shape[1], kv_heads)
                for length in range(5, 8):
                    cached, _ = model(ids[:, length - 1:length], caches=caches, offset=length - 1)
                    caches = [block.attn.last_cache for block in model.blocks]
                    whole, _ = model(ids[:, :length])
                    torch.testing.assert_close(cached[:, -1], whole[:, -1],
                                               rtol=1e-5, atol=1e-6)

                # 2 token を一度に cache に継ぎ足しても、後ろの token を前へ漏らさない。
                chunked, _ = model(ids[:, 7:9], caches=caches, offset=7)
                for position in (7, 8):
                    whole, _ = model(ids[:, :position + 1])
                    torch.testing.assert_close(chunked[:, position - 7], whole[:, -1],
                                               rtol=1e-5, atol=1e-6)

                changed = ids.clone()
                changed[:, 5:] = torch.randint(cfg.vocab_size, changed[:, 5:].shape)
                a, _ = model(ids)
                b, _ = model(changed)
                torch.testing.assert_close(a[:, :5], b[:, :5], rtol=1e-5, atol=1e-6)

    def test_generate_reprefills_at_context_boundary(self):
        cfg = self.small(context=8)
        model = MicroLM(cfg).eval()
        seed = torch.randint(cfg.vocab_size, (1, 7))
        generated = model.generate(seed.clone(), max_new_tokens=14, top_k=1)

        expected = seed.clone()
        for _ in range(14):
            logits, _ = model(expected[:, -cfg.context:])
            expected = torch.cat((expected, logits[:, -1].argmax(dim=-1, keepdim=True)), dim=1)
        self.assertTrue(torch.equal(generated, expected))

        # prefill 窓より長い prompt も末尾だけを位置 0 から処理する。
        long_seed = torch.randint(cfg.vocab_size, (1, 11))
        got = model.generate(long_seed.clone(), max_new_tokens=3, top_k=1)
        self.assertEqual(got.shape, (1, 14))
        with self.assertRaisesRegex(ValueError, "RoPE"):
            model(long_seed[:, :1], offset=cfg.context)

    def test_legacy_mha_keys_and_target_size(self):
        cfg = self.small(n_kv_heads=0, ffn_dim=0)
        model = MicroLM(cfg)
        self.assertEqual(model.blocks[0].attn.qkv.weight.shape, (3 * cfg.d_model, cfg.d_model))
        old_config = vars(cfg).copy()
        del old_config["n_kv_heads"]
        del old_config["ffn_dim"]
        del old_config["gqa_backend"]
        saved = io.BytesIO()
        torch.save({"config": old_config, "model": model.state_dict()}, saved)
        saved.seek(0)
        blob = torch.load(saved, weights_only=False)
        restored = MicroLM(Config(**blob["config"]))
        restored.load_state_dict(blob["model"], strict=True)
        self.assertEqual(restored.cfg.kv_heads, cfg.n_heads)
        self.assertEqual(restored.cfg.d_ff, cfg.d_ff)

        large = Config(vocab_size=24576, n_layers=12, d_model=640, n_heads=10,
                       n_kv_heads=2, ffn_dim=1792, context=1024, qk_norm=True, ple=False)
        self.assertEqual(MicroLM(large).parameter_count(), 68_830_336)

    def test_bad_grouping_is_rejected(self):
        with self.assertRaises(ValueError):
            self.small(n_kv_heads=3)
        with self.assertRaises(ValueError):
            self.small(d_model=30)


if __name__ == "__main__":
    unittest.main()
