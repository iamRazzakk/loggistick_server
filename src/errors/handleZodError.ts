import { ZodError } from 'zod';
import { IErrorMessage } from '../types/errors.types';

// Zod 4 has no `error.errors` any more (this file used to read it as if it
// were a Mongoose ValidationError): read `issues`. Same response as before:
// one entry per issue, path is Zod's path array (e.g. ["body", "email"]).
const handleZodError = (error: ZodError) => {
    const errorMessages: IErrorMessage[] = (error.issues ?? []).map((issue) => ({
        path: issue.path as unknown as IErrorMessage['path'],
        message: issue.message,
    }));

    const statusCode = 400;
    return {
        statusCode,
        message: 'Validation Error',
        errorMessages
    };
}
export default handleZodError;
