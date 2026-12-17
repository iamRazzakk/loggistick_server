import { Schema, model } from "mongoose";
import { IRole, RoleModel } from "./role.interface";

const roleSchema = new Schema<IRole, RoleModel>(
  {
    name: { type: String, required: true, trim: true, maxlength: 60 },
    nameKey: { type: String, required: true },
    description: { type: String, trim: true, maxlength: 300 },
    permissions: { type: [String], default: [] },
    templateKey: { type: String },
    isActive: { type: Boolean, default: true },
    createdBy: { type: Schema.Types.ObjectId, ref: "User" },
    updatedBy: { type: Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true },
);

roleSchema.index({ nameKey: 1 }, { unique: true });
roleSchema.index({ templateKey: 1 }, { unique: true, sparse: true });

export const Role = model<IRole, RoleModel>("Role", roleSchema);
