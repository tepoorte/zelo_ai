import type { ActivityListener } from "../agent/tools.js";
import type { TurnReply } from "../agent/state.js";
import type { ProductPhoto } from "../commerce/types.js";
export type { TurnActivity } from "../agent/tools.js";

export type ChannelPrincipal =
  | { channel: "web"; sessionKey: string; token: string }
  | { channel: "whatsapp"; sessionKey: string; userId: string; customerId: string; adminToken?: string; token?: string };

export interface ConversationMessage { role: "user" | "assistant"; content: string; productPhotos?: ProductPhoto[] }
export type TranscribeAudio = (audio: Buffer, mimeType: string) => Promise<string>;
export interface ConversationPage { messages: ConversationMessage[]; nextBeforeId: string | null }

export interface ChannelAgent {
  runTurn(principal: ChannelPrincipal, text: string, requestId: string, onActivity?: ActivityListener,
    onIntermediate?: (message: string) => Promise<void>): Promise<TurnReply>;
  readBasket?(principal: ChannelPrincipal): Promise<unknown>;
  readConversation?(principal: ChannelPrincipal): Promise<ConversationMessage[]>;
  listConversationPage?(principal: ChannelPrincipal, beforeId: string | null): Promise<ConversationPage>;
}

export interface LoginSession {
  userId: string;
  email?: string;
  token: string;
  expires?: string;
}
