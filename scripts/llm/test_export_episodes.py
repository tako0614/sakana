"""Synthetic canonical-archive contract test; no operational DB is opened."""
import hashlib
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np
import sentencepiece as spm

ROOT = Path(__file__).resolve().parents[2]
EXPORT = ROOT / 'scripts/llm/export-episodes.mjs'
TOKENIZE = ROOT / 'scripts/llm/tokenize-episodes.py'
GUILD = 'test-guild'


def anchor(want_val):
    for i in range(1000):
        value = f'anchor-{i:03d}'
        is_val = int.from_bytes(hashlib.sha256(f'{GUILD}:{value}'.encode()).digest()[:4], 'big') % 20 == 0
        if is_val == want_val:
            return value
    raise AssertionError('no split anchor')


class EpisodeExportTest(unittest.TestCase):
    def test_structure_split_and_persona_mask(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            dbpath = root / 'snapshot.sqlite'
            conn = sqlite3.connect(dbpath)
            conn.executescript('''
                CREATE TABLE messages (message_id TEXT PRIMARY KEY, guild_id TEXT, channel_id TEXT,
                  parent_id TEXT, author_id TEXT, author_name TEXT, is_bot INTEGER, content TEXT,
                  extra TEXT, created_at INTEGER, edited_at INTEGER, reply_to TEXT,
                  reaction_count INTEGER, deleted INTEGER, structure_json TEXT);
                CREATE TABLE channels (channel_id TEXT PRIMARY KEY, guild_id TEXT, parent_id TEXT,
                  is_thread INTEGER, is_private INTEGER, complete INTEGER, oldest_id TEXT,
                  newest_id TEXT, message_count INTEGER, updated_at INTEGER);
                CREATE TABLE message_versions (id INTEGER PRIMARY KEY, message_id TEXT,
                  content TEXT, edited_at INTEGER, deleted INTEGER, observed_until INTEGER);
                CREATE TABLE message_reactions (message_id TEXT, emoji TEXT, count INTEGER);
            ''')
            conn.executemany('INSERT INTO channels VALUES (?,?,?,?,?,?,?,?,?,?)', [
                ('ch', GUILD, None, 0, 0, 1, None, None, 0, 0),
                ('private', GUILD, None, 0, 1, 1, None, None, 0, 0),
                ('private-thread', GUILD, 'private', 1, 0, 1, None, None, 0, 0),
                ('orphan-thread', GUILD, 'unfetched-parent', 1, 0, 1, None, None, 0, 0),
            ])
            speakers = [{'token': f'<|s{i}|>', 'userId': f'person-{i}', 'rank': i} for i in range(147)]
            registry = root / 'speakers.json'
            registry.write_text(json.dumps(speakers), encoding='utf8')

            def add(mid, author, at, content, reply=None, deleted=0, kind='reply', channel='ch', edited=None, bot=0):
                structure = {'version': 1, 'reference': {'kind': kind if reply else 'none',
                    'messageId': reply, 'availability': 'not_fetched'}, 'forwarded': [],
                    'thread': {'id': None, 'parentChannelId': None}}
                conn.execute('INSERT INTO messages VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                    (mid, GUILD, channel, None, author, author, bot, content, '', at,
                     edited, reply, 0, deleted, json.dumps(structure)))

            train_anchor = anchor(False)
            val_anchor = anchor(True)
            add(train_anchor, 'person-1', 1000, '起点 こんにちは')
            add('train-target', 'person-0', 2000, '返信 一つ目', train_anchor)
            add('other-branch', 'person-2', 3000, '別枝です', train_anchor)
            add('train-target-two', 'person-0', 4000, '正確な親です', 'other-branch')
            add('deleted-parent', 'person-1', 5000, '秘密の削除本文', deleted=1)
            add('unknown-target', 'person-0', 6000, '削除親に返信', 'deleted-parent')
            add('missing-target', 'person-0', 7000, '未知親に返信', 'absent-id')
            add('forwarded', 'person-0', 8000, '', train_anchor, kind='forward')
            add('private-message', 'person-0', 9000, '非公開本文', channel='private')
            add('private-thread-message', 'person-0', 9500, 'スレッド非公開本文', channel='private-thread')
            add('orphan-message', 'person-0', 9600, '親情報がないスレッド', channel='orphan-thread')
            add('edited-target', 'person-0', 10000, '後から変えた本文', edited=12000)
            conn.execute('INSERT INTO message_versions(message_id,content,edited_at,deleted,observed_until) VALUES (?,?,?,?,?)',
                         ('edited-target', '最初の本文', None, 0, 12000))
            add('too-long', 'person-0', 11000, '長' * 20000)
            for i in range(20):
                add(f'filler-{i:02d}', 'person-2', 20000 + i * 1000, f'短い発言{i}')
            add('deep-reply', 'person-0', 41000, '遠い親への返信', train_anchor)
            add('bot-target', 'person-3', 42000, 'bot発言', bot=1)
            add('late-reply', 'person-0', 4_000_000, '別episodeから返信', train_anchor)
            add(val_anchor, 'person-1', 8_000_000, '評価の起点')
            add('val-target', 'person-0', 8_001_000, '評価の返信', val_anchor)
            conn.commit()
            conn.close()
            output = root / 'corpus'
            subprocess.run(['node', str(EXPORT), '--db', str(dbpath), '--guild-id', GUILD,
                            '--speakers', str(registry), '--private-channels', 'exclude', '--out', str(output)],
                           cwd=ROOT, check=True, capture_output=True, text=True)
            episodes = [json.loads(x) for x in (output / 'episodes.jsonl').read_text().splitlines()]
            by_id = {m['id']: (e, m) for e in episodes for m in e['messages']}
            self.assertNotIn('private-message', by_id)
            self.assertNotIn('private-thread-message', by_id)
            self.assertNotIn('orphan-message', by_id)
            self.assertEqual(json.loads((output / 'stats.json').read_text())['unknownVisibilityExcluded'], 1)
            self.assertEqual(json.loads((output / 'stats.json').read_text())['visibilityCounts']['private'], 2)
            self.assertEqual(os.stat(output).st_mode & 0o777, 0o700)
            self.assertEqual(os.stat(output / 'episodes.jsonl').st_mode & 0o777, 0o600)
            self.assertEqual(by_id['train-target-two'][1]['reply']['exactParentId'], 'other-branch')
            self.assertEqual(by_id['unknown-target'][1]['reply']['state'], 'deleted')
            self.assertEqual(by_id['missing-target'][1]['reply']['state'], 'not_fetched')
            self.assertIsNone(by_id['deleted-parent'][1]['body'])
            self.assertNotIn('秘密の削除本文', (output / 'episodes.jsonl').read_text())
            self.assertEqual(by_id['late-reply'][0]['split'], by_id[train_anchor][0]['split'])
            self.assertTrue(by_id['bot-target'][1]['isBot'])
            self.assertEqual(by_id[val_anchor][0]['split'], 'val')
            self.assertEqual(by_id[train_anchor][0]['split'], 'train')
            train_spans = [json.loads(x) for x in (output / 'train.spans.jsonl').read_text().splitlines()]
            self.assertNotIn('forwarded', [x['targetId'] for x in train_spans])
            self.assertNotIn('bot-target', [x['targetId'] for x in train_spans])
            self.assertIn('edited-target', [x['targetId'] for x in train_spans])
            train_text = (output / 'train.txt').read_text()
            self.assertEqual(json.loads((output / 'stats.json').read_text())['registeredBotTargetsExcluded'], 1)
            self.assertIn('最初の本文', train_text)
            self.assertIn('too-long', [x['targetId'] for x in train_spans])
            self.assertNotIn('後から変えた本文', train_text)
            self.assertNotIn('非公開本文', train_text)
            self.assertIn('<|re|>m2<|body|>正確な親です', train_text)
            self.assertIn('<|re|>unknown<|body|>削除親に返信', train_text)
            deep_line = next(line for line, span in zip(train_text.splitlines(), train_spans, strict=True)
                             if span['targetId'] == 'deep-reply')
            self.assertIn(f'm0 <|s1|><|body|>起点 こんにちは', deep_line)
            self.assertIn('<|re|>m0<|body|>遠い親への返信', deep_line)
            run = subprocess.run([sys.executable, str(TOKENIZE), str(output), '--vocab-size', '512'],
                                 cwd=ROOT, capture_output=True, text=True)
            self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
            self.assertNotIn('too-long', [json.loads(x)['targetId'] for x in
                              (output / 'train.spans.jsonl').read_text().splitlines()])
            self.assertGreater(json.loads((output / 'stats.json').read_text())['tokenization']['train']['overContextSkipped'], 0)
            sp = spm.SentencePieceProcessor(model_file=str(output / 'tok.model'))
            for name in ('train', 'val'):
                ids = np.load(output / f'{name}.u16.npy')
                keep = np.load(output / f'{name}.keep-mask.u8.npy')
                windows = np.load(output / f'{name}.windows.npy')
                self.assertEqual(len(ids), len(keep))
                self.assertEqual(windows.shape[1], 2)
                self.assertGreater(int(keep.sum()), 0)
                self.assertTrue(set(np.unique(keep)).issubset({0, 1}))
                cursor = 0
                spans = [json.loads(x) for x in (output / f'{name}.spans.jsonl').read_text().splitlines()]
                lines = (output / f'{name}.txt').read_text().splitlines()
                self.assertEqual(len(lines), len(windows))
                for index, (line, span) in enumerate(zip(lines, spans, strict=True)):
                    pieces = sp.encode(line, out_type=int)
                    local = keep[cursor:cursor + len(pieces)]
                    window = windows[index]
                    self.assertEqual(window.tolist(), [cursor, len(pieces)])
                    self.assertLessEqual(len(pieces), 1025)
                    self.assertGreater(int(local[1:].sum()), 0)
                    self.assertEqual(pieces, ids[cursor:cursor + len(pieces)].tolist())
                    wanted = line.encode()[span['bodyStart']:span['bodyEnd']].decode()
                    self.assertEqual(sp.decode(ids[cursor:cursor + len(pieces)][local == 1].tolist()), wanted + '<|end|>')
                    cursor += len(pieces)
                self.assertEqual(cursor, len(ids))
            model_hash = hashlib.sha256((output / 'tok.model').read_bytes()).hexdigest()
            prior_ids = np.load(output / 'train.u16.npy').copy()
            reuse = subprocess.run([sys.executable, str(TOKENIZE), str(output),
                                    '--vocab-size', '512', '--reuse-tokenizer'],
                                   cwd=ROOT, capture_output=True, text=True)
            self.assertEqual(reuse.returncode, 0, reuse.stdout + reuse.stderr)
            self.assertEqual(hashlib.sha256((output / 'tok.model').read_bytes()).hexdigest(), model_hash)
            np.testing.assert_array_equal(np.load(output / 'train.u16.npy'), prior_ids)
            invalid_reuse = subprocess.run([sys.executable, str(TOKENIZE), str(output),
                                            '--vocab-size', '513', '--reuse-tokenizer'],
                                           cwd=ROOT, capture_output=True, text=True)
            self.assertNotEqual(invalid_reuse.returncode, 0)
            self.assertIn('vocabulary is', invalid_reuse.stderr)
            included = root / 'included'
            subprocess.run(['node', str(EXPORT), '--db', str(dbpath), '--guild-id', GUILD,
                            '--speakers', str(registry), '--private-channels', 'include', '--out', str(included)],
                           cwd=ROOT, check=True, capture_output=True, text=True)
            included_ids = {m['id'] for e in map(json.loads, (included / 'episodes.jsonl').read_text().splitlines())
                            for m in e['messages']}
            self.assertIn('private-message', included_ids)
            self.assertIn('private-thread-message', included_ids)
            self.assertIn('orphan-message', included_ids)
            included_stats = json.loads((included / 'stats.json').read_text())
            self.assertEqual(included_stats['unknownVisibilityIncluded'], 1)
            self.assertEqual(included_stats['unknownVisibilityExcluded'], 0)


if __name__ == '__main__':
    unittest.main()
