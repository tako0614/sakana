import importlib.util
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
spec = importlib.util.spec_from_file_location("prepare_rl", Path(__file__).with_name("prepare-episode-rl.py"))
prepare = importlib.util.module_from_spec(spec)
spec.loader.exec_module(prepare)


class Tokenizer:
    def unk_id(self):
        return -1

    def piece_to_id(self, text):
        return -1 if text.startswith("<|s") and text not in ("<|s0|>", "<|s1|>") else 1

    def encode(self, text, out_type=int):
        return list(text.encode())


class TrajectoryTest(unittest.TestCase):
    def episode(self):
        messages = []
        for i, text in enumerate(("寝不足", "わかるよ", "朝までゲーム？", "そうなんだよ", "一緒に寝よう", "それが正解")):
            messages.append({"id": str(i), "authorId": str(i % 2),
                             "speakerToken": f"<|s{i % 2}|>", "body": text,
                             "deleted": False, "editedAt": None, "originalAvailable": True,
                             "isBot": False, "structure": {},
                             "reply": {"exactParentId": str(i - 1) if i else None,
                                       "kind": "reply" if i else "none"}})
        return {"id": "episode-1", "component": 1, "snapshotId": "source",
                "split": "train", "messages": messages}

    def test_states_preserve_real_replies_without_future_actions(self):
        row = prepare.trajectory(self.episode(), [1, 3, 5], Tokenizer(), "0")
        self.assertIsNotNone(row)
        first, second, last = row["transitions"]
        self.assertNotIn("ゲーム", first["prefix"])
        self.assertNotIn("正解", second["prefix"])
        self.assertIn("朝までゲーム？", second["prefix"])
        self.assertEqual(second["reply_to"], "2")
        self.assertIn("<|re|>m2<|body|>", second["prefix"])
        self.assertEqual([x["remaining_actions"] for x in row["transitions"]], [3, 2, 1])
        self.assertFalse(first["task_terminal"])
        self.assertTrue(last["task_terminal"])
        self.assertEqual(last["conversation_terminal"], "unknown")
        self.assertTrue(all(x["reward"] is None for x in row["transitions"]))

    def test_edited_deleted_or_missing_observation_is_not_a_transition(self):
        for key, value in (("editedAt", 123), ("deleted", True), ("originalAvailable", False)):
            episode = self.episode()
            episode["messages"][2][key] = value
            with self.subTest(key=key):
                self.assertIsNone(prepare.trajectory(episode, [1, 3, 5], Tokenizer(), "0"))

    def test_missing_reply_parent_is_not_replaced(self):
        episode = self.episode()
        episode["messages"][3]["reply"]["exactParentId"] = "not-observed"
        self.assertIsNone(prepare.trajectory(episode, [1, 3, 5], Tokenizer(), "0"))

    def test_removed_message_placeholder_is_not_a_human_observation(self):
        episode = self.episode()
        episode["messages"][2]["body"] = "One message removed from a suspended account."
        self.assertIsNone(prepare.trajectory(episode, [1, 3, 5], Tokenizer(), "0"))

    def test_bot_actions_and_same_speaker_monologues_are_excluded(self):
        episode = self.episode()
        episode["messages"][3]["isBot"] = True
        self.assertIsNone(prepare.trajectory(episode, [1, 3, 5], Tokenizer(), "0"))
        episode = self.episode()
        episode["messages"][2]["authorId"] = "1"
        self.assertIsNone(prepare.trajectory(episode, [1, 3, 5], Tokenizer(), "0"))


if __name__ == "__main__":
    unittest.main()
