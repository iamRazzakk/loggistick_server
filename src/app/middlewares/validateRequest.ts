import { NextFunction, Request, Response } from 'express';
import { ZodType } from 'zod';

const validateRequest = (schema: ZodType) => async (req: Request, res: Response, next: NextFunction) => {
    try {
        await schema.parseAsync({
            body: req.body,
            params: req.params,
            query: req.query,
            cookies: req.cookies
        });
        next();
    } catch (error) {
        next(error);
    }
}
export default validateRequest;