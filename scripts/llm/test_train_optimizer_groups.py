"""Optimizer grouping without executing the training CLI."""
import ast
from pathlib import Path
from types import SimpleNamespace
import unittest

import torch


class OptimizerGroupsTest(unittest.TestCase):
    def test_matrices_excludes_all_embedding_tables_and_tied_head(self):
        source = ast.parse(Path(__file__).with_name("train.py").read_text())
        function = next(node for node in source.body
                        if isinstance(node, ast.FunctionDef) and node.name == "param_groups")
        model = torch.nn.Module()
        model.embed = torch.nn.Embedding(11, 4)
        model.ple_table = torch.nn.Embedding(11, 8)
        model.head = torch.nn.Linear(4, 11, bias=False)
        model.head.weight = model.embed.weight
        model.ple_gate = torch.nn.Linear(4, 8, bias=False)
        model.norm = torch.nn.LayerNorm(4)
        namespace = {"model": model, "torch": torch,
                     "args": SimpleNamespace(wd_mode="matrices")}
        exec(compile(ast.Module(body=[function], type_ignores=[]), "train.py", "exec"), namespace)
        groups = namespace["param_groups"]()
        decay = {id(p) for group in groups if group["weight_decay"] > 0 for p in group["params"]}
        plain = {id(p) for group in groups if group["weight_decay"] == 0 for p in group["params"]}
        self.assertEqual(decay, {id(model.ple_gate.weight)})
        self.assertEqual(plain, {id(model.embed.weight), id(model.ple_table.weight),
                                 id(model.norm.weight), id(model.norm.bias)})
        params = [p for group in groups for p in group["params"]]
        self.assertEqual(len(params), len({id(p) for p in params}))
        self.assertEqual(decay | plain, {id(p) for p in model.parameters()})
        namespace["args"].wd_mode = "all"
        self.assertEqual({id(p) for p in namespace["param_groups"]()}, decay | plain)


if __name__ == "__main__":
    unittest.main()
