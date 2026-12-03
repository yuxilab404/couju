import type { IdeaStatus, IdeaSummary, PublicUser } from '@couju/protocol';
import { expect, it } from 'vitest';
import { ideasTeaser } from './ideasTeaser.ts';

const user = (id: number): PublicUser => ({ id, nickname: `u${id}`, avatarUrl: null, rating: 1000 });
const idea = (id: string, status: IdeaStatus, voters: number[], myVote = false): IdeaSummary => ({
  id, name: id, players: { min: 2, max: 6 }, minutes: 15, oneLine: '…', rules: [],
  ai: { level: '中', note: '…' }, status, addedAt: '2026-12-01',
  voters: voters.map(user), myVote, comments: 0,
});

it('没有候选就不显示', () => {
  expect(ideasTeaser([])).toBeNull();
  expect(ideasTeaser([idea('a', 'live', [1]), idea('b', 'shelved', [])])).toBeNull();
});

it('只算候选：按票数排前三、投票人去重、标出我投的', () => {
  const t = ideasTeaser([
    idea('a', 'idea', [1]),
    idea('b', 'idea', [2, 3, 1], true),
    idea('c', 'idea', []),
    idea('d', 'idea', [4, 2]),
    idea('e', 'live', [9]),
  ]);
  expect(t).toEqual({
    count: 4,
    top: ['b', 'd', 'a'],
    voters: [2, 3, 1, 4].map(user),
    voterCount: 4,
    mine: ['b'],
  });
});

it('头像最多给 limit 个，人数照算全部', () => {
  const t = ideasTeaser([idea('a', 'idea', [1, 2, 3, 4, 5])], 3);
  expect(t?.voters.map((u) => u.id)).toEqual([1, 2, 3]);
  expect(t?.voterCount).toBe(5);
});
