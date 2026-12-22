import { Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import { JwtPayload } from "jsonwebtoken";
import catchAsync from "../../../shared/catchAsync";
import sendResponse from "../../../shared/sendResponse";
import config from "../../../config";
import { validTwilioSignature } from "../../../services/sms.service";
import * as NotifyHttp from "./notify.http.service";

const ok = <T>(res: Response, message: string, data: T, pagination?: any) =>
  sendResponse(res, { statusCode: StatusCodes.OK, success: true, message, data, pagination });

const actor = (req: Request) => req.user as JwtPayload;

export const NotifyController = {
  catalog: catchAsync(async (_req, res) => ok(res, "Notification settings", await NotifyHttp.getCatalog())),
  saveSettings: catchAsync(async (req, res) =>
    ok(res, "Notification settings saved", await NotifyHttp.saveSettings(req.body ?? {}, actor(req))),
  ),
  preview: catchAsync(async (req, res) => ok(res, "Preview", NotifyHttp.previewTemplate(req.body ?? {}))),
  testSend: catchAsync(async (req, res) => ok(res, "Test sent", await NotifyHttp.testSend(req.body ?? {}, actor(req)))),
  deliveries: catchAsync(async (req, res) => {
    const { data, pagination, last24h } = await NotifyHttp.listDeliveries(req.query as Record<string, unknown>);
    sendResponse(res, { statusCode: StatusCodes.OK, success: true, message: "Delivery history", data: { items: data, last24h }, pagination });
  }),
  resend: catchAsync(async (req, res) =>
    ok(res, "Notification sent again", await NotifyHttp.resendDelivery(String(req.params.id), actor(req))),
  ),
  getPreferences: catchAsync(async (req, res) =>
    ok(res, "Notification preferences", await NotifyHttp.getPreferences(String(actor(req).id))),
  ),
  updatePreferences: catchAsync(async (req, res) =>
    ok(
      res,
      "Notification preferences saved",
      await NotifyHttp.updatePreferences(String(actor(req).id), req.body ?? {}, `${actor(req).role}:settings`),
    ),
  ),
  updatePreferencesForUser: catchAsync(async (req, res) =>
    ok(
      res,
      "Notification preferences saved",
      await NotifyHttp.updatePreferencesForUser(String(req.params.userId), req.body ?? {}, actor(req)),
    ),
  ),
  getPreferencesForUser: catchAsync(async (req, res) =>
    ok(res, "Notification preferences", await NotifyHttp.getPreferencesForUser(String(req.params.userId), actor(req))),
  ),
  acknowledge: catchAsync(async (req, res) =>
    ok(res, "Acknowledged", await NotifyHttp.acknowledgeNotice(String(req.params.id), actor(req))),
  ),
  /** Twilio STOP / START replies. Signed by Twilio; anything else gets 403. */
  inboundSms: catchAsync(async (req: Request, res: Response) => {
    const url = config.sms.inboundUrl;
    if (!url || !validTwilioSignature(url, req.body ?? {}, req.header("X-Twilio-Signature"))) {
      res.status(StatusCodes.FORBIDDEN).type("text/xml").send("<Response/>");
      return;
    }
    await NotifyHttp.handleInboundSms(req.body?.From, req.body?.Body);
    // Twilio sends its own STOP / START confirmation text.
    res.status(StatusCodes.OK).type("text/xml").send("<Response/>");
  }),
};
