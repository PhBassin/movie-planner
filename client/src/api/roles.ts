import { z } from 'zod';
import apiClient from './core';
import type { RoleWithPermissions, Permission, PermissionCategoryLabel } from '../types/role';
import { RoleWithPermissionsSchema, PermissionSchema, PermissionCategoryLabelSchema } from '../schemas/role';
import type { ApiResponse } from '../types/index.js';

/**
 * Validates API response data using Zod schemas
 * Throws descriptive error if data doesn't match expected structure
 */
function validateResponse<T>(schema: z.ZodSchema<T>, data: unknown, context: string): T {
  try {
    return schema.parse(data);
  } catch (error) {
    if (error instanceof z.ZodError) {
      console.error(`[API Validation Error] ${context}:`, {
        issues: error.issues,
        receivedData: data,
      });
      throw new Error(
        `Invalid data received from server (${context}): ${error.issues.map((e: z.ZodIssue) => `${e.path.join('.')}: ${e.message}`).join(', ')}`,
        { cause: error }
      );
    }
    throw error;
  }
}

export const rolesApi = {
  // List all roles
  getAll: (): Promise<RoleWithPermissions[]> =>
    apiClient.get<ApiResponse<unknown>>('/roles').then((r) => 
      validateResponse(z.array(RoleWithPermissionsSchema), r.data, 'GET /roles')
    ),

  // Create a role
  create: (data: { name: string; description?: string }): Promise<RoleWithPermissions> =>
    apiClient.post<ApiResponse<unknown>>('/roles', data).then((r) => 
      validateResponse(RoleWithPermissionsSchema, r.data, 'POST /roles')
    ),

  // Update a role
  update: (id: number, data: { name?: string; description?: string }): Promise<RoleWithPermissions> =>
    apiClient.put<ApiResponse<unknown>>(`/roles/${id}`, data).then((r) => 
      validateResponse(RoleWithPermissionsSchema, r.data, `PUT /roles/${id}`)
    ),

  // Delete a role
  delete: (id: number): Promise<void> =>
    apiClient.delete(`/roles/${id}`),

  // Set permissions for a role
  setPermissions: (id: number, permissionIds: number[]): Promise<RoleWithPermissions> =>
    apiClient.put<ApiResponse<unknown>>(`/roles/${id}/permissions`, { permission_ids: permissionIds }).then((r) => 
      validateResponse(RoleWithPermissionsSchema, r.data, `PUT /roles/${id}/permissions`)
    ),

  // List all available permissions
  getAllPermissions: (): Promise<Permission[]> =>
    apiClient.get<ApiResponse<unknown>>('/roles/permissions').then((r) => 
      validateResponse(z.array(PermissionSchema), r.data, 'GET /roles/permissions')
    ),

  // List all permission category labels
  getPermissionCategoryLabels: (): Promise<PermissionCategoryLabel[]> =>
    apiClient.get<ApiResponse<unknown>>('/roles/permission-categories').then((r) => 
      validateResponse(z.array(PermissionCategoryLabelSchema), r.data, 'GET /roles/permission-categories')
    ),
};
