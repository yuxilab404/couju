/**
 * 服务端 ⇄ 浏览器的 WebSocket 消息（ARCHITECTURE.md §5）。
 * 服务端只看这里的外层字段；relay.data / meta / checkpoint 对服务端是不透明的。
 */

export type UserId = number;

export interface PublicUser {
  id: UserId;
  nickname: string;
  /** 没有头像时为 null，前端画首字 */
  avatarUrl: string | null;
  /** 账号积分（ADR-0007），初始 RATING.initial */
  rating: number;
}

export interface Me extends PublicUser {
  email: string;
  isAdmin: boolean;
}

export interface Member extends PublicUser {
  connected: boolean;
  /** 入房顺序，选新房主时用 */
  joinedAt: number;
}

export interface RoomSummary {
  id: string;
  hostId: UserId;
  hostName: string;
  members: PublicUser[];
  /** 房主写的不透明摘要，平台层大厅解释 */
  meta: unknown;
  createdAt: number;
}

export type RelayTarget = 'host' | 'all' | UserId[];

/**
 * 房主上报的一局输赢（ADR-0007）。服务端只按"谁赢谁输"算积分，不认识游戏：
 * gameId 只是记进历史的标签。
 */
export interface MatchReport {
  /** 房主开局时生成，进快照；同一个 matchId 只记一次，换房主后重报也不会重复计分 */
  matchId: string;
  gameId: string;
  /** 本局分量，平台已夹到 [0, RATING.maxWeight]；服务端会再夹一次 */
  weight: number;
  /** 赢的真人；bot 不参与积分 */
  winners: UserId[];
  /** 输的真人 */
  losers: UserId[];
}

export interface RatingChange {
  userId: UserId;
  before: number;
  after: number;
}

/** 服务端记下一局后回给房主的结果；重复上报回同一份 */
export interface MatchRating {
  matchId: string;
  changes: RatingChange[];
}

/** 一条积分历史（个人资料页） */
export interface RatingHistoryEntry {
  matchId: string;
  gameId: string;
  at: number;
  won: boolean;
  before: number;
  after: number;
}

export const RATING = {
  initial: 1200,
  /** 两个真人对局、分量 1、水平相当时，赢家拿 K/2 */
  k: 32,
  maxWeight: 3,
  maxPlayers: 12,
} as const;

/** 浏览器 → 服务端 */
export type ClientMsg =
  | { t: 'ping' }
  | { t: 'lobby.watch' }
  | { t: 'lobby.unwatch' }
  | { t: 'room.create'; meta: unknown }
  | { t: 'room.join'; roomId: string }
  | { t: 'room.leave' }
  | { t: 'room.meta'; meta: unknown }
  | { t: 'room.checkpoint'; data: string | null }
  /** 仅房主；一局结束时上报输赢 */
  | { t: 'rating.report'; report: MatchReport }
  | { t: 'relay'; to: RelayTarget; data: unknown };

/** 服务端 → 浏览器 */
export type ServerMsg =
  | { t: 'pong' }
  | { t: 'hello'; me: Me }
  | { t: 'lobby.rooms'; rooms: RoomSummary[] }
  | { t: 'room.state'; roomId: string; hostId: UserId; members: Member[]; meta: unknown }
  /** 换房主：发给所有人；给新房主的那份带最新快照 */
  | { t: 'room.host'; roomId: string; hostId: UserId; checkpoint?: string | null }
  | { t: 'room.left'; roomId: string; reason: 'leave' | 'closed' | 'replaced' }
  | { t: 'relay'; from: UserId; data: unknown }
  /** 回给上报的房主 */
  | { t: 'rating.result'; result: MatchRating }
  | { t: 'error'; code: ErrorCode; message: string };

export type ErrorCode = 'bad_request' | 'not_found' | 'not_host' | 'not_in_room' | 'too_large' | 'rate_limited';

/** 服务端兜底上限，防程序出错，不是防作弊 */
export const LIMITS = {
  maxMessageBytes: 64 * 1024,
  /** 每个连接每秒最多消息数（实时游戏输入约 30/s，留余量） */
  maxMessagesPerSecond: 120,
  /** 房主掉线多久后换人（ms） */
  hostGraceMs: 15_000,
  pingIntervalMs: 10_000,
  /** 这么久没收到任何消息视为掉线 */
  deadAfterMs: 30_000,
} as const;

export const WS_PATH = '/ws';

// ── 灵感区（ADR-0011）：候选内容在前端目录的 ideas.json，票和反馈在服务端；只走 HTTP，不走 WebSocket ──

/** idea 候选、building 在做、live 已上线、shelved 搁置 */
export type IdeaStatus = 'idea' | 'building' | 'live' | 'shelved';

export interface IdeaRuleSection {
  title: string;
  items: string[];
}

/** ideas.json 里的一条，人写的内容，服务端只校验形状 */
export interface IdeaDef {
  /** 小写字母、数字、连字符，定了不改（票和反馈挂在它上面） */
  id: string;
  /** 站内显示名 */
  name: string;
  /** 原名，让朋友一眼认出是哪个游戏，比如 "Coup" */
  aka?: string;
  players: { min: number; max: number };
  /** 一局大约几分钟 */
  minutes: number;
  oneLine: string;
  rules: IdeaRuleSection[];
  ai: { level: '低' | '中' | '高'; note: string };
  status: IdeaStatus;
  /** 上线后对应 web/src/games.ts 里的游戏 id */
  gameId?: string;
  /** 哪天加进来的，YYYY-MM-DD */
  addedAt: string;
}

export interface IdeaSummary extends IdeaDef {
  /** 投了「想玩」的人，先投的在前 */
  voters: PublicUser[];
  myVote: boolean;
  comments: number;
}

export interface IdeaComment {
  id: number;
  ideaId: string;
  user: PublicUser;
  body: string;
  at: number;
}

/** 给 Claude 读的汇总（GET /api/ideas/export） */
export interface IdeasExport {
  generatedAt: number;
  ideas: {
    id: string;
    name: string;
    aka?: string;
    status: IdeaStatus;
    votes: { nickname: string; at: number }[];
    comments: { nickname: string; body: string; at: number }[];
  }[];
}

export const IDEAS = {
  /** 一条反馈最多几个字 */
  commentMaxChars: 500,
  /** 每人每天最多发几条反馈（北京时间） */
  commentsPerDay: 50,
} as const;

// ── 朋友反馈与上线提醒（ADR-0012）：只走 HTTP ──

/** 反馈里「想玩什么类型的游戏」的选项；用来挑灵感区的新候选 */
export const GAME_TYPES = ['卡牌', '嘴炮推理', '派对反应', '策略桌游', '骰子运气', '合作', '两人对战'] as const;

/** 提交反馈时前端顺带带上的位置，方便看是在哪儿遇到的问题 */
export interface FeedbackContext {
  /** 站内路径，比如 /room/abc123 */
  path: string;
  roomId?: string;
  gameId?: string;
  gameName?: string;
  /** 房间阶段：waiting / playing / ended */
  phase?: string;
}

/** 上线提醒：反馈的东西或投票想玩的游戏上线后，下次打开凑局弹一次 */
export interface ShipNotice {
  id: number;
  text: string;
  at: number;
}

/** 给 Claude 读的反馈汇总（GET /api/ops/feedback） */
export interface FeedbackExport {
  generatedAt: number;
  feedback: {
    id: number;
    userId: number;
    nickname: string;
    body: string;
    gameTypes: string[];
    context: FeedbackContext;
    at: number;
    mailedAt: number | null;
    shippedAt: number | null;
    shipNote: string;
  }[];
  /** 所有反馈里勾选的类型计数，多的在前 */
  gameTypeCounts: { type: string; count: number }[];
  /** 票数达到门槛的候选 */
  ideaMilestones: { ideaId: string; reachedAt: number; mailedAt: number | null; shippedAt: number | null; shipNote: string }[];
}

export const FEEDBACK = {
  /** 一条反馈最多几个字 */
  maxChars: 1000,
  /** 每人每天最多几条（北京时间） */
  perDay: 20,
  /** 自己填的类型最多几个字 */
  customTypeMaxChars: 30,
  /** 一个候选几个人想玩就发邮件排开发 */
  ideaVoteThreshold: 2,
  /** 反馈和投票邮件每天最多发几封（和登录验证码共用 Resend 额度，留够给登录） */
  mailsPerDay: 30,
  /** 上线说明最多几个字 */
  shipNoteMaxChars: 100,
} as const;
