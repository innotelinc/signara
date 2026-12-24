import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { FieldType, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthenticatedUser } from '../../common/types';

export interface TemplateFieldInput {
  type: FieldType;
  name?: string;
  key?: string;
  isRequired?: boolean;
  pageNumber?: number;
  /** Which signer fills this field, by order index (0 = first signer). */
  assigneeOrder?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  options?: unknown;
}

const MAX_FIELDS_PER_TEMPLATE = 200;

@Injectable()
export class TemplatesService {
  constructor(private readonly prisma: PrismaService) {}

  async create(
    user: AuthenticatedUser,
    data: {
      name: string;
      description?: string;
      workspaceId?: string;
      variables?: Record<string, string>;
      fields?: TemplateFieldInput[];
    },
  ) {
    const orgId = user.org?.id;
    if (!orgId) throw new ForbiddenException('No active tenant');

    if ((data.fields?.length ?? 0) > MAX_FIELDS_PER_TEMPLATE) {
      throw new BadRequestException(
        `A template may define at most ${MAX_FIELDS_PER_TEMPLATE} fields`,
      );
    }
    if (data.workspaceId) await this.assertWorkspaceInTenant(orgId, data.workspaceId);

    return this.prisma.template.create({
      data: {
        organizationId: orgId,
        workspaceId: data.workspaceId,
        name: data.name,
        description: data.description,
        variables: data.variables as object,
        createdById: user.id,
        fields: data.fields ? { create: data.fields.map((f) => this.toFieldCreate(f)) } : undefined,
      },
      include: { fields: true },
    });
  }

  /**
   * Turns a signing request into a reusable template. The document, signer
   * order and placed fields travel; names, emails and field values do not (a
   * template is a blank form, not a copy of someone's signed agreement).
   */
  async createFromRequest(
    user: AuthenticatedUser,
    requestId: string,
    input: { name?: string; description?: string } = {},
  ) {
    const orgId = user.org?.id;
    if (!orgId) throw new ForbiddenException('No active tenant');
    const request = await this.prisma.signingRequest.findFirst({
      where: { id: requestId, organizationId: orgId },
      include: {
        document: { select: { title: true } },
        signers: { orderBy: { orderIndex: 'asc' }, select: { id: true, orderIndex: true } },
        fields: { orderBy: [{ pageNumber: 'asc' }, { createdAt: 'asc' }] },
      },
    });
    if (!request) throw new NotFoundException('Signing request not found');
    if (request.fields.length > MAX_FIELDS_PER_TEMPLATE) {
      throw new BadRequestException(
        `A template may define at most ${MAX_FIELDS_PER_TEMPLATE} fields`,
      );
    }

    const orderBySigner = new Map(request.signers.map((signer) => [signer.id, signer.orderIndex]));
    const baseTitle = request.title ?? request.document.title;
    const name = (input.name?.trim() || `${baseTitle} template`).slice(0, 120);
    return this.prisma.template.create({
      data: {
        organizationId: orgId,
        createdById: user.id,
        name,
        description:
          input.description?.trim() || `Fields copied from the signing request "${baseTitle}"`,
        status: 'ACTIVE',
        fields: request.fields.length
          ? {
              create: request.fields.map((field) => ({
                type: field.type,
                name: field.name,
                key: field.key,
                isRequired: field.isRequired,
                pageNumber: field.pageNumber,
                assigneeOrder: field.signerId ? (orderBySigner.get(field.signerId) ?? 0) : 0,
                x: field.x,
                y: field.y,
                width: field.width,
                height: field.height,
                options: (field.options ?? undefined) as Prisma.InputJsonValue | undefined,
              })),
            }
          : undefined,
      },
      include: { fields: true },
    });
  }

  async list(
    user: AuthenticatedUser,
    query: {
      status?: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
      workspaceId?: string;
      limit?: number;
      offset?: number;
    },
  ) {
    const orgId = user.org?.id!;
    const where: Prisma.TemplateWhereInput = {
      organizationId: orgId,
      ...(query.status ? { status: query.status } : {}),
      ...(query.workspaceId ? { workspaceId: query.workspaceId } : {}),
    };
    const [total, items] = await this.prisma.$transaction([
      this.prisma.template.count({ where }),
      this.prisma.template.findMany({
        where,
        include: { _count: { select: { fields: true, documents: true } } },
        orderBy: { updatedAt: 'desc' },
        skip: query.offset ?? 0,
        take: Math.min(query.limit ?? 25, 100),
      }),
    ]);
    return { total, items };
  }

  async get(user: AuthenticatedUser, id: string) {
    const orgId = user.org?.id!;
    const template = await this.prisma.template.findFirst({
      where: { id, organizationId: orgId },
      include: { fields: { orderBy: { pageNumber: 'asc' } } },
    });
    if (!template) throw new NotFoundException('Template not found');
    return template;
  }

  async update(
    user: AuthenticatedUser,
    id: string,
    data: {
      name?: string;
      description?: string;
      status?: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
      workspaceId?: string;
      variables?: Record<string, string>;
      fields?: TemplateFieldInput[];
    },
  ) {
    const orgId = user.org?.id!;
    await this.get(user, id); // ownership check
    if (data.fields && data.fields.length > MAX_FIELDS_PER_TEMPLATE) {
      throw new BadRequestException(
        `A template may define at most ${MAX_FIELDS_PER_TEMPLATE} fields`,
      );
    }
    if (data.workspaceId) await this.assertWorkspaceInTenant(orgId, data.workspaceId);

    return this.prisma.$transaction(async (tx) => {
      const template = await tx.template.update({
        where: { id },
        data: {
          name: data.name,
          description: data.description,
          status: data.status,
          workspaceId: data.workspaceId,
          variables: data.variables as object | undefined,
        },
      });
      if (data.fields) {
        await tx.templateField.deleteMany({ where: { templateId: id } });
        await tx.templateField.createMany({
          data: data.fields.map((f) => ({ templateId: id, ...this.toFieldCreate(f) })),
        });
      }
      return tx.template.findUnique({ where: { id }, include: { fields: true } });
    });
  }

  async remove(user: AuthenticatedUser, id: string) {
    const orgId = user.org?.id!;
    const template = await this.prisma.template.findFirst({ where: { id, organizationId: orgId } });
    if (!template) throw new NotFoundException('Template not found');
    await this.prisma.template.delete({ where: { id } });
    return { success: true };
  }

  private async assertWorkspaceInTenant(
    organizationId: string,
    workspaceId: string,
  ): Promise<void> {
    const workspace = await this.prisma.workspace.findFirst({
      where: { id: workspaceId, organizationId },
    });
    if (!workspace) throw new NotFoundException('Workspace not found in the active organization');
  }

  private toFieldCreate(f: TemplateFieldInput): Prisma.TemplateFieldCreateWithoutTemplateInput {
    return {
      type: f.type,
      name: f.name,
      key: f.key,
      isRequired: f.isRequired ?? true,
      pageNumber: f.pageNumber ?? 1,
      assigneeOrder: f.assigneeOrder ?? 0,
      x: f.x,
      y: f.y,
      width: f.width,
      height: f.height,
      options: f.options as object | undefined,
    };
  }
}
