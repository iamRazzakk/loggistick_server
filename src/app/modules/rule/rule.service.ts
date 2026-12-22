import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import { IRule } from "./rule.interface";
import { Rule } from "./rule.model";
import { redisService } from "../../../redis/redis.service";

const RULE_TYPES = ["privacy", "terms", "about"] as const;
type RuleType = (typeof RULE_TYPES)[number];
/** Rich-text CMS page; generous, but bounded. */
const RULE_CONTENT_MAX = 200_000;

// GET /rule/:type is public. The type is part of the Redis key, so it must be
// one of the known pages — otherwise anyone can create unlimited cache keys.
const assertRuleType = (type: unknown): RuleType => {
  if (!RULE_TYPES.includes(type as RuleType)) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `type must be one of: ${RULE_TYPES.join(", ")}`,
    );
  }
  return type as RuleType;
};

const createRuleToDB = async (rule: IRule) => {
  const type = assertRuleType(rule?.type);
  const content = rule?.content;
  if (typeof content !== "string" || !content.trim()) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "content is required");
  }
  if (content.length > RULE_CONTENT_MAX) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "content is too long");
  }

  const existingRule = await Rule.findOne({ type });
  if (existingRule) {
    const updated = await Rule.findOneAndUpdate(
      { type },
      { $set: { content } },
      { returnDocument: "after", runValidators: true },
    ).lean();
    await redisService.del(`rule:${type}`);
    return updated;
  }
  const created = await Rule.create({ type, content });
  await redisService.del(`rule:${type}`);
  return created;
};

const getRuleFromDB = async (rawType: RuleType) => {
  const type = assertRuleType(rawType);
  const data = await redisService.get(`rule:${type}`);
  if (data) {
    return JSON.parse(data);
  }
  const rule = await Rule.findOne({ type }).lean().select("-__v");
  await redisService.post({
    key: `rule:${type}`,
    value: JSON.stringify(rule),
    expiration: 60 * 60 * 24 * 30,
  });
  return rule;
};

export const RuleService = {
  createRuleToDB,
  getRuleFromDB,
};
