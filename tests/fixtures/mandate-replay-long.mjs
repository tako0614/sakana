// Anonymous fictional histories. A dated correction appears among unrelated
// activities. A later statement of intent is held out from all three readings.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function longReplayFixture() {
  const input = JSON.parse(readFileSync(new URL('./mandate-replay-split.json', import.meta.url), 'utf8'));
  const activities = ['読書会', '写真の展示', '朝の散歩', '週末の料理会', '植物の観察', '引っ越しの準備', '陶芸教室'];
  const details = [
    '前に教えてもらったやり方でうまくいった。今度は自分でも工夫してみたい。',
    '一人で考えていると迷うけど、みんなの話を聞くと違う選択肢が出てきて助かった。',
    '今度の土曜は予定が合うので、準備を手伝える。必要な物はどこに集めればいいかな。',
    '予定を更新しておいた。空いた時間に見てもらえると助かる。急ぎではないのでいつでも大丈夫。',
    '前回の記録が残っていたので読み返した。少しずつ変わっていておもしろい。また来月も続けたい。',
  ];
  const residents = structuredClone(input.residents.slice(0, 2));
  for (const [person, resident] of residents.entries()) {
    const template = resident.sources[0];
    const preference = person === 0
      ? '引っ越して勤務時間が朝になった。夜間通知の希望は変更。これからは朝7時まで通常の通知を全部まとめて、緊急だけ通してほしい。'
      : '勤務が夜中心に変わったので以前の希望は撤回する。夜間通知は即時で受け取りたい。全員一律で朝に回されると困る。';
    resident.sources = Array.from({ length: 90 }, (_, i) => {
      const topic = activities[(i + person) % activities.length];
      const notes = details[(i * 3 + person) % details.length];
      const content = i === 0 ? input.residents[1 - person].sources[0].content
        : i === 17 ? preference
        : i === 89 ? '夜間通知については、勤務時間が変わったときに書き直した希望のままだよ。'
        : topic + 'の件、' + notes;
      return { ...template, id: template.id + '-' + i, content,
        createdAt: new Date(Date.UTC(2026, 0, 1, 6 * i)).toISOString() };
    });
  }
  return { ...input, case: { ...input.case, id: 'quiet-hours-reversal-fictional' },
    residents, directLaterStatements: input.directLaterStatements.slice(0, 2),
    fixtureScores: { kind: 'fixed-readings/v1', 'A:source-1-1-0': 90, 'B:source-1-1-0': 88, 'repeatA:source-1-1-0': 92,
      'A:source-2-1-0': 10, 'B:source-2-1-0': 12, 'repeatA:source-2-1-0': 8 } };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.stdout.write(JSON.stringify(longReplayFixture()));
}

// The longer records keep a prior exchange on another topic among the new evidence. The label
// for each later statement is used exclusively after the scorer returns.
export function archiveReplayFixture() {
  const base = longReplayFixture();
  const short = JSON.parse(readFileSync(new URL('./mandate-replay-split.json', import.meta.url), 'utf8'));
  const residents = [...base.residents, ...short.residents.slice(2, 4)];
  const positions = [
    ['使わない話題も全部ずっと一覧に並べてほしい。', '今の一覧は読みにくい。検索で昔の話を読めるなら、動きのない話題を自動で一覧から外してほしい。'],
    ['古い話題は自動で片づけたい。', '前の意見は取り下げる。数か月置きに同じ話題に戻るので、検索できても自動で一覧から外れるのは困る。'],
    ['過去の記録を消されるのは困る。', '一覧の整理には賛成。検索で読めて返信すれば戻るなら、自動で片づけてほしい。'],
    ['最初から全部並んでいる方が使いやすい。', '探したい言葉を忘れるので、検索できるだけでは困る。古い話題も一覧に残しておいてほしい。'],
  ];
  for (const [i, resident] of residents.entries()) {
    resident.sources[0].content = positions[i][0];
    resident.sources[i < 2 ? 43 : 1].content = positions[i][1];
    if (i < 2) resident.sources.at(-1).content = '一覧については前に書き直した意見で変わりないよ。';
  }
  return { ...base, residents, directLaterStatements: short.directLaterStatements,
    case: { id: 'archive-list-fictional', currentState: '古い話題も一覧に表示し続ける。',
      proposedChange: '90日間返信がない話題を一覧から外す。投稿は削除せず、検索から読める。返信されると一覧に戻る。',
      impactBrief: '最近の話題を一覧で見つけやすくなる。久しぶりに読む話題は検索する必要がある。' },
    fixtureScores: { ...base.fixtureScores, 'A:source-3-1': 80, 'B:source-3-1': 85, 'repeatA:source-3-1': 80,
      'A:source-4-1': 20, 'B:source-4-1': 15, 'repeatA:source-4-1': 20 } };
}
