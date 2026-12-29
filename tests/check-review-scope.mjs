import assert from 'node:assert/strict';
import { PolityStorage } from '../host/physics/storage.ts';
import { advanceSingleProposal } from '../laws/governance/brake.ts';
import { readPendingAmendmentPlans } from '../laws/governance/draft-queue.ts';
import { reviewUsingBase, scopesOverlap } from '../laws/governance/review-scope.ts';
import { sha256Short } from '../laws/shared/polity-utils.ts';

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
try {
  const db = storage.polityDb;
  const parent = 'a'.repeat(40), current = 'b'.repeat(40);
  const ctx = { now: () => 12345, host:{ activeCommit:current, discord:null }, services:new Map(), log(){} };
  function insert(id, path, commit, status) {
    const diff = 'diff --git a/' + path + ' b/' + path + '\n--- a/' + path + '\n+++ b/' + path + '\n@@ -1 +1 @@\n-old\n+new\n';
    db.prepare("INSERT INTO proposals (proposal_id,guild_id,tier,status,title,summary,proposer_domain,base_commit,candidate_commit,created_at_ms,changed_files_json,diff_text) VALUES (?, 'g','restricted',?,?,?,'governance',?,?,1,?,?)")
      .run(id,status,id,id,parent,commit,JSON.stringify([path]),diff);
    storage.setLawKv('governance','policy_frame:g:' + id, { guildId:'g',baseCommit:parent });
    storage.setLawKv('governance','policy_record:g:' + id, {
      frameId:id, sources:[{id:'message',available:true}], discussionId:'topic-'+id, petitionId:'petition-'+id,
      rationale:{issue:'test',currentState:'old',proposedChange:'new',expectedBurden:'none',observableResult:'ok'},
      diffHash:sha256Short(diff,32),
    });
  }
  insert('first','laws/demo/a.ts',current,'finalized');
  insert('second','laws/demo/b.ts','c'.repeat(40),'voting_window');
  insert('third','laws/demo/c.ts','d'.repeat(40),'review_pending');
  insert('lost','laws/demo/d.ts','e'.repeat(40),'ballot_rejected');
  const lookup = scope => reviewUsingBase(storage,'g',parent,scope);
  assert.equal(lookup({targetPaths:['laws/demo/x.ts']}),undefined);
  assert.equal(lookup({targetPaths:['laws/demo/c.ts']}),'third');
  assert.equal(lookup({targetPaths:['laws/demo/']}),'second');
  assert.equal(lookup({targetPaths:['worker/x.ts'],petitionId:'petition-third'}),'third');
  assert.equal(lookup({targetPaths:['worker/x.ts'],deliberationId:'topic-second'}),'second');
  assert.equal(scopesOverlap({targetPaths:['laws/demo']},{targetPaths:['laws/demo2/b.ts']}),false);
  for (const id of ['second','third','lost','second']) await advanceSingleProposal(ctx,storage,id);
  const queue=readPendingAmendmentPlans(storage,'g');
  assert.deepEqual(queue.map(p=>p.title),['second','third']);
  for (const p of queue) {
    assert.match(p.draftChange,/\+new/);
    assert.deepEqual(p.sourceMessageIds,['message']);
    assert.equal(p.proposalId,undefined);
    assert.equal(p.prepared,undefined);
    assert.equal(p.reviewId,undefined);
    assert.equal(p.socialScore,undefined);
  }
  assert.equal(db.prepare("SELECT status FROM proposals WHERE proposal_id='second'").get().status,'stale_conflict');
  assert.equal(db.prepare("SELECT status FROM proposals WHERE proposal_id='lost'").get().status,'ballot_rejected');
  console.log('[PASS] Independent review scope, durable new-parent drafting, no stale approval or rejected proposal replay');
} finally { storage.close(); }
