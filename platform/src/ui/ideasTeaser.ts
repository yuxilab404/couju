/**
 * 大厅顶上「下一个游戏投票中」卡片要显示的东西（ADR-0011 的灵感区入口）。
 * 纯函数，只从 /api/ideas 的列表里算，方便单测。
 */
import type { IdeaSummary, PublicUser, UserId } from '@couju/protocol';

export interface IdeasTeaser {
  /** 状态为「候选」的个数 */
  count: number;
  /** 按想玩票数排在前面的候选名，最多 3 个 */
  top: string[];
  /** 投过票的人（去重，票多的候选上的人在前），最多 limit 个 */
  voters: PublicUser[];
  /** 投过票的总人数（去重） */
  voterCount: number;
  /** 我投了的候选名 */
  mine: string[];
}

/** 没有候选时返回 null，大厅就不显示这张卡 */
export function ideasTeaser(ideas: IdeaSummary[], limit = 6): IdeasTeaser | null {
  const open = ideas.filter((i) => i.status === 'idea').sort((a, b) => b.voters.length - a.voters.length);
  if (open.length === 0) return null;
  const seen = new Map<UserId, PublicUser>();
  for (const i of open) for (const u of i.voters) if (!seen.has(u.id)) seen.set(u.id, u);
  return {
    count: open.length,
    top: open.slice(0, 3).map((i) => i.name),
    voters: [...seen.values()].slice(0, limit),
    voterCount: seen.size,
    mine: open.filter((i) => i.myVote).map((i) => i.name),
  };
}
