import crypto from 'crypto';
import { model, Schema } from 'mongoose';
import { IResetToken, ResetTokenModel } from './resetToken.interface';

const resetTokenSchema = new Schema<IResetToken, ResetTokenModel>(
  {
    user: {
      type: Schema.Types.ObjectId,
      ref: 'User',
    },
    // SHA-256 of the token given to the client (never the token itself).
    token: {
      type: String,
      required: true,
    },
    expireAt: {
      type: Date,
      required: true,
    },
  },
  { timestamps: true }
);

// Lookup by token is O(log n) instead of a collection scan.
resetTokenSchema.index({ token: 1 }, { unique: true });
// MongoDB deletes expired tokens by itself (the collection no longer grows forever).
resetTokenSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });
resetTokenSchema.index({ user: 1 });

const hashToken = (raw: string) =>
  crypto.createHash('sha256').update(String(raw)).digest('hex');

//token check (takes the raw token the client holds)
resetTokenSchema.statics.isExistToken = async (
  token: string
): Promise<IResetToken | null> => {
  return await ResetToken.findOne({ token: hashToken(token) });
};

//token validity check (takes the raw token the client holds)
resetTokenSchema.statics.isExpireToken = async (token: string) => {
    const currentDate = new Date();
    const resetToken = await ResetToken.findOne({
      token: hashToken(token),
      expireAt: { $gt: currentDate },
    });
    return !!resetToken;
};

export const ResetToken = model<IResetToken, ResetTokenModel>('Token', resetTokenSchema);
