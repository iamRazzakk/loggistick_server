/** Room every authenticated socket joins — emit to a person with io.to(userRoom(id)). */
export const userRoom = (userId: string) => `user:${userId}`;
