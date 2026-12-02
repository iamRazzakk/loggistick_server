import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import { IMessage, Message } from "../message";
import { IChat } from "./chat.interface";
import { Chat } from "./chat.model";

const isObjectIdString = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{24}$/i.test(value);

const escapeRegex = (value: string) =>
  value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const createChatToDB = async (payload: any): Promise<IChat> => {
  const participants = Array.isArray(payload) ? payload.map(String) : [];
  if (
    participants.length !== 2 ||
    !participants.every(isObjectIdString) ||
    participants[0] === participants[1]
  ) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid chat participant");
  }

  // Exactly this pair. `$all` alone also matched a chat with more people, and
  // a self-chat ([a, a]) matched ANY chat of `a`.
  const isExistChat: IChat | null = await Chat.findOne({
    participants: { $all: participants, $size: 2 },
  });

  if (isExistChat) {
    return isExistChat;
  }
  const chat: IChat = await Chat.create({ participants });
  return chat;
};

type LastMessage = Pick<IMessage, "text" | "sender"> & {
  _id: unknown;
  createdAt?: Date;
};

const getChatFromDB = async (user: any, search: string): Promise<IChat[]> => {
  const term =
    typeof search === "string" ? escapeRegex(search.trim().slice(0, 100)) : "";
  const chats: any = await Chat.find({ participants: { $in: [user.id] } })
    .populate({
      path: "participants",
      select: "_id firstName lastName middleName profile",
      match: {
        _id: { $ne: user.id }, // Exclude user.id in the populated participants
        // Users have firstName/middleName/lastName (the old filter used a
        // non-existent `name`, so any search returned nothing). Escaped: no
        // regex injection / ReDoS.
        ...(term && {
          $or: ["firstName", "middleName", "lastName"].map((field) => ({
            [field]: { $regex: term, $options: "i" },
          })),
        }),
      },
    })
    .select("participants status");

  // Filter out chats where no participants match the search (empty participants)
  const filteredChats: any[] = (chats ?? []).filter(
    (chat: any) => chat?.participants?.length > 0,
  );
  if (!filteredChats.length) return [];

  // Last message of every chat in ONE query (was one findOne per chat: N+1).
  // Uses the { chatId: 1, createdAt: -1 } index.
  const lastMessages: (LastMessage & { _id: unknown })[] =
    await Message.aggregate([
      { $match: { chatId: { $in: filteredChats.map((chat) => chat._id) } } },
      { $sort: { chatId: 1, createdAt: -1 } },
      {
        $group: {
          _id: "$chatId",
          messageId: { $first: "$_id" },
          text: { $first: "$text" },
          sender: { $first: "$sender" },
          createdAt: { $first: "$createdAt" },
        },
      },
    ]);
  const lastByChat = new Map(
    lastMessages.map((row: any) => [
      String(row._id),
      {
        _id: row.messageId ?? row._id,
        text: row.text,
        sender: row.sender,
        createdAt: row.createdAt,
      },
    ]),
  );

  return filteredChats.map((chat: any) => ({
    ...chat.toObject(),
    lastMessage: lastByChat.get(String(chat._id)) ?? null,
  }));
};

export const ChatService = { createChatToDB, getChatFromDB };
