import { Model, Types } from "mongoose";

/** QA-17: a named set of dashboard permissions, assigned to staff users. */
export interface IRole {
  _id?: Types.ObjectId;
  name: string;
  /** Lower-cased name, for the unique index ("Dispatcher" = "dispatcher"). */
  nameKey: string;
  description?: string;
  /** "<page>" or "<page>:<action>", see util/permissionRouteList. */
  permissions: string[];
  /** Set for the built-in templates (still editable, never re-seeded). */
  templateKey?: string;
  isActive: boolean;
  createdBy?: Types.ObjectId;
  updatedBy?: Types.ObjectId;
}

export type RoleModel = Model<IRole>;
