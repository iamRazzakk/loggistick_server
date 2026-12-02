import { randomInt } from "crypto";

// 6-digit code from a CSPRNG. Math.random() is predictable: its internal state
// can be recovered from a few observed outputs, which lets OTPs be guessed.
const generateOTP = () => randomInt(100000, 1000000);

export default generateOTP;
