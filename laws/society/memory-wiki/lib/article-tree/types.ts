export interface ArticleSource {
  id: string;
  channelId: string;
  authorId: string;
  authorName: string;
  createdAt: number;
  editedAt: number | null;
  replyTo: string | null;
  content: string;
}

export interface ArticleConversation {
  id: string;
  sources: readonly ArticleSource[];
}

export interface ArticleWindow {
  id: string;
  channelId: string;
  fromId: string;
  toId: string;
  fromMs: number;
  toMs: number;
}

export interface ArticleParagraph {
  id: number;
  text: string;
  sourceIds: string[];
  subjectIds?: string[];
}

export interface ArticlePageHeader {
  path: string;
  title: string;
  summary: string;
  aliases: string[];
}

export interface ArticlePage extends ArticlePageHeader {
  paragraphs: ArticleParagraph[];
}

export interface ArticleDraft {
  pages: (ArticlePageHeader & { paragraphs: { id?: number; text: string; sourceIds: string[]; subjectIds?: string[] }[] })[];
  skipped: { id: string; reason: string }[];
}

export interface ArticleCoverage {
  conversations: number;
  covered: number;
  skipped: number;
}

export interface ArticlePublication extends ArticleCoverage {
  pages: number;
  paragraphs: number;
  links: number;
}
