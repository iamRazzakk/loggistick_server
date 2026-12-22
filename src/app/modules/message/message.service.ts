import { JwtPayload } from "jsonwebtoken";
import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import { USER_ROLES } from "../../../enums/user";
import { userRoom } from "../../../helpers/socketHelper";
import { Chat } from "../chat";
import { IMessage } from "./message.interface";
import { Message } from "./message.model";
import { getDataScope } from "../../../helpers/dataScope";
import { assertRiderInScope } from "../user";

/** Longest message text accepted. */
const MAX_TEXT_LENGTH = 5000;
/** Most messages returned per request (newest first). */
const MAX_PAGE_SIZE = 1000;

const toPositiveInt = (value: unknown, fallback: number) => {
  if (typeof value !== "string" && typeof value !== "number") return fallback;
  const n = Math.floor(Number(value));
  return Number.isSafeInteger(n) && n >= 1 ? n : fallback;
};

// Admins and dispatchers (with /support scope, checked on the route) can
// read/answer any chat. Riders and drivers only their own chats.
const STAFF_ROLES: string[] = [USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER];

const getChatForUser = async (chatId: unknown, user: JwtPayload) => {
  // Strict 24-hex: Types.ObjectId.isValid also accepts any 12-char string.
  if (typeof chatId !== "string" || !/^[0-9a-f]{24}$/i.test(chatId)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid chat id");
  }
  const chat = await Chat.findById(chatId).select("participants").lean();
  if (!chat) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Chat not found");
  }
  const participantIds = (chat.participants ?? []).map(String);
  const isParticipant = participantIds.includes(String(user.id));
  if (!isParticipant && !STAFF_ROLES.includes(user.role)) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      "You are not a participant of this chat",
    );
  }
  // QA-17: staff limited to some Funding Sources open only chats with their
  // riders (drivers are shared). Anything else answers 404.
  if (!isParticipant) {
    const scope = await getDataScope(user);
    for (const id of participantIds) {
      await assertRiderInScope(scope, id, "Chat not found");
    }
  }
  return { chat, participantIds };
};

const sendMessageToDB = async (
  payload: any,
  user: JwtPayload,
): Promise<IMessage> => {
  const text = typeof payload?.text === "string" ? payload.text : undefined;
  const image = typeof payload?.image === "string" ? payload.image : undefined;
  if (text !== undefined && text.length > MAX_TEXT_LENGTH) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `Message is too long (max ${MAX_TEXT_LENGTH} characters)`,
    );
  }
  if (!text?.trim() && !image) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Message is empty");
  }

  const { participantIds } = await getChatForUser(
    String(payload?.chatId ?? ""),
    user,
  );

  // Receiver must be someone else in this chat.
  const receiver =
    payload?.receiver && participantIds.includes(String(payload.receiver))
      ? String(payload.receiver)
      : participantIds.find((id) => id !== String(user.id));
  if (!receiver) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid receiver");
  }

  // Only known fields; sender always comes from the token.
  const response = await Message.create({
    chatId: payload.chatId,
    sender: user.id,
    receiver,
    text,
    image,
  });

  // Realtime: only to the chat's participants (not every connected socket).
  //@ts-ignore
  const io = global.io;
  if (io) {
    const rooms = participantIds.map(userRoom);
    io.to(rooms).emit(`getMessage::${payload.chatId}`, response);
  }

  return response;
};

const getMessageFromDB = async (
  id: string,
  user: JwtPayload,
  query: Record<string, unknown> = {},
): Promise<IMessage[]> => {
  await getChatForUser(id, user);
  // Bounded history: newest MAX_PAGE_SIZE by default (was the whole chat).
  // Optional ?page=&limit= for older ones. Served by { chatId, createdAt }.
  const limit = Math.min(toPositiveInt(query.limit, MAX_PAGE_SIZE), MAX_PAGE_SIZE);
  const page = Math.min(toPositiveInt(query.page, 1), 10_000);
  const messages = await Message.find({ chatId: id }, null, {
    skip: (page - 1) * limit,
    limit,
  }).sort({ createdAt: -1 });
  return messages;
};

export const MessageService = { sendMessageToDB, getMessageFromDB };
