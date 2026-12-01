/** Email verification by OTP. */
import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import { emailHelper } from "../../../helpers/emailHelper";
import { emailTemplate } from "../../../shared/emailTemplate";
import { IVerifyEmail } from "../../../types/auth";
import cryptoToken from "../../../util/cryptoToken";
import generateOTP from "../../../util/generateOTP";
import { ResetToken } from "../resetToken";
import { User } from "../user";
import { jwtHelpers } from "../../../helpers/jwtHelper";
import { redisService } from "../../../redis/redis.service";

//verify email
export const verifyEmailToDB = async (payload: IVerifyEmail) => {
  const { email, oneTimeCode } = payload;
  const isExistUser = await User.findOne({ email }).lean();
  if (!isExistUser) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "User doesn't exist!");
  }
  const authentication = await redisService.get(
    `otp:${isExistUser?.email?.toString()}`,
  );
  if (!authentication) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid otp!");
  }
  if (Number(authentication) !== Number(oneTimeCode)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Invalid otp!");
  }

  let message;
  let data;

  if (!isExistUser.verified) {
    await User.findOneAndUpdate({ email }, { verified: true });
    await redisService.del(`otp:${isExistUser.email.toString()}`);
    message = "Email verify successfully";
    data = {
      accessToken: jwtHelpers.createAccessToken({
        id: isExistUser._id.toString(),
        role: isExistUser.role,
        tokenVersion: isExistUser.tokenVersion,
      }),
    };
  } else {
    await User.findOneAndUpdate(
      { _id: isExistUser._id },
      {
        isResetPassword: true,
      },
    );

    //create token ;
    const createToken = cryptoToken();
    await ResetToken.create({
      user: isExistUser._id,
      token: createToken,
      expireAt: new Date(Date.now() + 5 * 60000),
    });
    await redisService.del(`otp:${isExistUser.email.toString()}`);
    message =
      "Verification Successful: Please securely store and utilize this code for reset password";
    data = createToken;
  }
  return { data, message };
};

export const resendVerificationEmailToDB = async (email: string) => {
  // Find the user by ID
  const existingUser: any = await User.findOne({ email: email }).lean();

  if (!existingUser) {
    throw new ApiError(
      StatusCodes.NOT_FOUND,
      "User with this email does not exist!",
    );
  }

  // Generate OTP and prepare email
  const otp = generateOTP();
  const emailValues = {
    name: existingUser.firstName,
    otp,
    email: existingUser.email,
  };

  const accountEmailTemplate = emailTemplate.createAccount(emailValues);
  emailHelper.sendEmail(accountEmailTemplate);

  // save to redis
  await redisService.post({
    key: `otp:${existingUser.email.toString()}`,
    value: Number(otp),
    expiration: 3 * 60000,
  });
};
