import { ErrorRequestHandler } from 'express';
import config from '../../config';
import ApiError from '../../errors/ApiErrors';
import handleValidationError from '../../errors/handleValidationError';
import handleZodError from '../../errors/handleZodError';
import { errorLogger } from '../../shared/logger';
import { IErrorMessage } from '../../types/errors.types';
import { StatusCodes } from 'http-status-codes';

const GENERIC_MESSAGE = 'Something went wrong';

const single = (message: string): IErrorMessage[] =>
    message ? [{ path: '', message }] : [];

// Multer limit codes → status. Size limits are 413, everything else is a bad request.
const MULTER_STATUS: Record<string, number> = {
    LIMIT_FILE_SIZE: StatusCodes.REQUEST_TOO_LONG,
    LIMIT_FIELD_VALUE: StatusCodes.REQUEST_TOO_LONG,
};

const globalErrorHandler: ErrorRequestHandler = (error, req, res, next) => {
    // Logging must never break the response: util.inspect can throw on some
    // error objects (e.g. ZodError), which used to turn a 400 into an HTML 500.
    try {
        config.node_env === 'development'
        ? console.log('🚨 globalErrorHandler', error)
        : errorLogger.error('🚨 globalErrorHandler', error);
    } catch {
        console.log('🚨 globalErrorHandler', error?.name, error?.message);
    }

    let statusCode = 500;
    let message = GENERIC_MESSAGE;
    let errorMessages: IErrorMessage[] = [];
    const code = error instanceof ApiError && error.code ? error.code : undefined;

    if (error?.name === 'ZodError') {
        const simplifiedError = handleZodError(error);
        statusCode = simplifiedError.statusCode;
        message = simplifiedError.message;
        errorMessages = simplifiedError.errorMessages;
    } else if (error?.name === 'ValidationError') {
        const simplifiedError = handleValidationError(error);
        statusCode = simplifiedError.statusCode;
        message = simplifiedError.message;
        errorMessages = simplifiedError.errorMessages;
    } else if (error?.name === 'TokenExpiredError') {
        statusCode = StatusCodes.UNAUTHORIZED;
        message = 'Session Expired';
        errorMessages = single('Your session has expired. Please log in again to continue.');
    } else if (error?.name === 'JsonWebTokenError') {
        statusCode = StatusCodes.UNAUTHORIZED;
        message = 'Invalid Token';
        errorMessages = single('Your token is invalid. Please log in again to continue.');
    } else if (error instanceof ApiError) {
        statusCode = error.statusCode;
        message = error.message;
        errorMessages = single(error.message);
    } else if (error?.name === 'CastError') {
        // Bad ObjectId / number in a path or filter. Mongoose's message names
        // the model and echoes the raw value, so only the field is reported.
        statusCode = StatusCodes.BAD_REQUEST;
        const field = typeof error.path === 'string' ? error.path : 'value';
        message = `Invalid ${field}`;
        errorMessages = [{ path: field, message }];
    } else if (error?.code === 11000) {
        // Unique index hit. The driver message contains the DB name, index and
        // the stored value (e.g. someone's email): report the field only.
        statusCode = StatusCodes.CONFLICT;
        const field = Object.keys(error.keyValue ?? error.keyPattern ?? {})[0] ?? 'value';
        message = `${field} already exists`;
        errorMessages = [{ path: field, message }];
    } else if (error?.type === 'StripeCardError') {
        // Card declined / expired: the rider must see Stripe's reason.
        statusCode = StatusCodes.PAYMENT_REQUIRED;
        message = error.message || 'Your card was declined';
        errorMessages = single(message);
    } else if (error?.name === 'MulterError') {
        statusCode = MULTER_STATUS[error.code] ?? StatusCodes.BAD_REQUEST;
        message = error.message || 'Invalid upload';
        errorMessages = [{ path: error.field ?? '', message }];
    } else if (
        error &&
        error.expose === true &&
        Number.isInteger(error.status) &&
        error.status >= 400 &&
        error.status < 500
    ) {
        // http-errors from express / body-parser (malformed JSON → 400,
        // body too large → 413): safe to show, they describe the request.
        statusCode = error.status;
        message =
            error.type === 'entity.parse.failed'
                ? 'Malformed JSON body'
                : error.message || GENERIC_MESSAGE;
        errorMessages = single(message);
    } else if (error instanceof Error) {
        // Unknown failure: its message can name hosts, paths or queries, so it
        // is only shown outside production. It is always logged above.
        message = config.node_env === 'production' ? GENERIC_MESSAGE : error.message;
        errorMessages = single(message);
    }

    res.status(statusCode).json({
        success: false,
        message,
        ...(code ? { code } : {}),
        errorMessages,
        stack: config.node_env === 'development' ? error?.stack : undefined,
    });
}

export default globalErrorHandler;
