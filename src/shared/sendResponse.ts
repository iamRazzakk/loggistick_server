import { Response } from 'express';

type IData<T> = {
    success: boolean;
    statusCode: number;
    message?: string;
    pagination?: {
        page: number;
        limit: number;
        totalPage: number;
        total: number;
    };
    data?: T;
    /** Plain-sentence warnings for a mutation (left out when there are none). */
    warnings?: string[];
    /** Requested fields the server did not save (left out when there are none). */
    ignoredFields?: string[];
};

const sendResponse = <T>(res: Response, data: IData<T>) => {
    const resData = {
        success: data.success,
        message: data.message,
        pagination: data.pagination,
        data: data.data,
        ...(data.warnings?.length ? { warnings: data.warnings } : {}),
        ...(data.ignoredFields?.length ? { ignoredFields: data.ignoredFields } : {}),
    };
    res.status(data.statusCode).json(resData);
};

export default sendResponse;
