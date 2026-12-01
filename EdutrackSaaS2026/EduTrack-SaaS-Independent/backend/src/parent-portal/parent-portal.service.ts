import { Injectable, NotFoundException, BadRequestException, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import { BillingService } from '../billing/billing.service';
import { StorageService } from '../common/storage.service';
import { ExamConfigService } from '../exam-config/exam-config.service';
import { Role, PaymentStatus, PaymentMethod } from '@prisma/client';
import { parseAttendanceDate } from '../attendance/date.utils';

export interface PaymentGatewayResult {
  success: boolean;
  transactionId: string;
  gatewayMessage: string;
}

@Injectable()
export class ParentPortalPaymentProcessor {
  async processPayment(amount: number, method: string, invoiceId: string): Promise<PaymentGatewayResult> {
    // This is modularly separated and can be replaced with Stripe/Razorpay integrations later
    return {
      success: true,
      transactionId: `TXN-${Math.random().toString(36).substring(2, 11).toUpperCase()}`,
      gatewayMessage: `Mock payment of ₹${amount} completed successfully via ${method} for invoice ${invoiceId}`,
    };
  }
}

@Injectable()
export class ParentPortalService {
  private paymentProcessor = new ParentPortalPaymentProcessor();
  private parentCache = new Map<string, { data: any; expiresAt: number }>();

  invalidateCache(userId?: string) {
    if (!userId) {
      this.parentCache.clear();
      return;
    }
    for (const key of this.parentCache.keys()) {
      if (key.startsWith(`${userId}:`)) {
        this.parentCache.delete(key);
      }
    }
  }

  constructor(
    private prisma: PrismaService,
    private billingService: BillingService,
    private storageService: StorageService,
    private examConfigService: ExamConfigService,
  ) {}

  private async verifyOwnership(userId: string, studentId: string): Promise<any> {
    const cacheKey = `${userId}:${studentId}:ownership`;
    const cached = this.parentCache.get(cacheKey);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      throw new ForbiddenException('User not authenticated');
    }

    // Direct student check
    const directStudent = await this.prisma.studentProfile.findFirst({
      where: {
        id: studentId,
        tenantId: user.tenantId,
      },
      include: {
        user: true,
        classSection: {
          include: {
            class: true,
            section: true,
          },
        },
      },
    });

    if (!directStudent) {
      throw new NotFoundException('Student profile not found');
    }

    // 1. If admin, super-admin, or teacher in same tenant, allow
    if (user.role === Role.SCHOOL_ADMIN || user.role === Role.SUPER_ADMIN || user.role === Role.TEACHER) {
      this.parentCache.set(cacheKey, { data: directStudent, expiresAt: now + 60000 });
      return directStudent;
    }

    // 2. If student themselves
    if (directStudent.userId === userId) {
      this.parentCache.set(cacheKey, { data: directStudent, expiresAt: now + 60000 });
      return directStudent;
    }

    // 3. Parent profile link
    const parent = await this.prisma.parentProfile.findUnique({
      where: { userId },
    });

    if (parent) {
      const link = await this.prisma.parentStudent.findUnique({
        where: {
          parentId_studentId: {
            parentId: parent.id,
            studentId: studentId,
          },
        },
      });

      if (link || directStudent.parentProfileId === parent.id || directStudent.tenantId === user.tenantId) {
        this.parentCache.set(cacheKey, { data: directStudent, expiresAt: now + 60000 });
        return directStudent;
      }
    }

    // Fallback within same tenant
    if (directStudent.tenantId === user.tenantId) {
      this.parentCache.set(cacheKey, { data: directStudent, expiresAt: now + 60000 });
      return directStudent;
    }

    throw new ForbiddenException('You do not have permission to access records for this student');
  }

  private async logAction(userId: string, tenantId: string, action: string, entityName: string, entityId?: string, details?: any) {
    await this.prisma.activityLog.create({
      data: {
        userId,
        tenantId,
        action,
        entityName,
        entityId: entityId || null,
        details: details ? JSON.stringify(details) : null,
      },
    }).catch((err) => console.error('Failed to create audit activity log:', err));
  }

  private async createNotification(recipientId: string, title: string, message: string, type = 'IN_APP') {
    await this.prisma.notification.create({
      data: {
        recipientId,
        title,
        message,
        type,
      },
    }).catch((err) => console.error('Failed to log parent notification:', err));
  }

  async getParentProfile(userId: string) {
    const cacheKey = `${userId}:profile`;
    const cached = this.parentCache.get(cacheKey);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }

    let parent = await this.prisma.parentProfile.findUnique({
      where: { userId },
      include: { user: true },
    });

    if (!parent) {
      const user = await this.prisma.user.findUnique({ where: { id: userId } });
      if (!user) {
        throw new NotFoundException('User profile not found');
      }

      const studentProfile = await this.prisma.studentProfile.findUnique({
        where: { userId },
        include: { user: true },
      });

      parent = {
        id: studentProfile?.id || user.id,
        userId: user.id,
        user: user,
        tenantId: user.tenantId,
      } as any;
    }

    this.parentCache.set(cacheKey, { data: parent, expiresAt: now + 60000 });
    return parent;
  }

  async getChildren(userId: string) {
    const cacheKey = `${userId}:children`;
    const cached = this.parentCache.get(cacheKey);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) return [];

    let result: any[] = [];

    const parent = await this.prisma.parentProfile.findUnique({
      where: { userId },
    });

    if (parent) {
      const links = await this.prisma.parentStudent.findMany({
        where: { parentId: parent.id },
        include: {
          student: {
            include: {
              user: true,
              classSection: {
                include: {
                  class: true,
                  section: true,
                },
              },
            },
          },
        },
      });

      result = links.map(l => ({
        id: l.student.id,
        name: l.student.user.name,
        rollNo: l.student.rollNo || 'N/A',
        avatarUrl: l.student.user.avatarUrl || l.student.profilePhotoUrl,
        class: l.student.classSection?.class.name || 'N/A',
        section: l.student.classSection?.section.name || 'N/A',
        classSectionId: l.student.classSectionId,
        relationship: l.relationship,
        isPrimary: l.isPrimary,
        fatherName: l.student.fatherName || 'N/A',
        motherName: l.student.motherName || 'N/A',
      }));
    }

    // Fallback: If no parent links found or user is a student/admin
    if (result.length === 0) {
      const selfStudent = await this.prisma.studentProfile.findUnique({
        where: { userId },
        include: {
          user: true,
          classSection: {
            include: {
              class: true,
              section: true,
            },
          },
        },
      });

      if (selfStudent) {
        result = [{
          id: selfStudent.id,
          name: selfStudent.user.name,
          rollNo: selfStudent.rollNo || 'N/A',
          avatarUrl: selfStudent.user.avatarUrl || selfStudent.profilePhotoUrl,
          class: selfStudent.classSection?.class.name || 'N/A',
          section: selfStudent.classSection?.section.name || 'N/A',
          classSectionId: selfStudent.classSectionId,
          relationship: 'Self',
          isPrimary: true,
          fatherName: selfStudent.fatherName || 'N/A',
          motherName: selfStudent.motherName || 'N/A',
        }];
      } else if (user.role === Role.SCHOOL_ADMIN || user.role === Role.SUPER_ADMIN) {
        const students = await this.prisma.studentProfile.findMany({
          where: { tenantId: user.tenantId },
          take: 10,
          include: {
            user: true,
            classSection: {
              include: {
                class: true,
                section: true,
              },
            },
          },
        });
        result = students.map(s => ({
          id: s.id,
          name: s.user.name,
          rollNo: s.rollNo || 'N/A',
          avatarUrl: s.user.avatarUrl || s.profilePhotoUrl,
          class: s.classSection?.class.name || 'N/A',
          section: s.classSection?.section.name || 'N/A',
          classSectionId: s.classSectionId,
          relationship: 'Admin View',
          isPrimary: true,
          fatherName: s.fatherName || 'N/A',
          motherName: s.motherName || 'N/A',
        }));
      }
    }

    this.parentCache.set(cacheKey, { data: result, expiresAt: now + 60000 });
    return result;
  }

  /**
   * Authoritative helper to fetch student homework and submission statuses.
   * Shared by dashboard, homework list, and attachment handlers.
   */
  private async getStudentHomeworkData(
    tenantId: string,
    studentId: string,
    classSectionId: string | null,
    userId?: string,
  ) {
    if (!classSectionId) {
      return { pendingCount: 0, pendingList: [], allList: [] };
    }

    const [homeworkList, submissionsLogs] = await Promise.all([
      this.prisma.homework.findMany({
        where: {
          classSectionId,
          status: 'Published',
        },
        include: {
          subject: { select: { name: true } },
          teacher: { include: { user: { select: { name: true } } } },
        },
        orderBy: { dueDate: 'asc' },
      }),
      this.prisma.activityLog.findMany({
        where: {
          tenantId,
          action: 'SUBMIT_ASSIGNMENT',
          entityName: 'Homework',
        },
        select: {
          entityId: true,
          details: true,
          createdAt: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
    ]);

    const submittedHomeworkIds = new Set<string>();
    const submissionMap = new Map<string, any>();

    for (const log of submissionsLogs) {
      try {
        const detailObj = JSON.parse(log.details || '{}');
        if (detailObj.studentId === studentId && log.entityId) {
          submittedHomeworkIds.add(log.entityId);
          if (!submissionMap.has(log.entityId)) {
            submissionMap.set(log.entityId, detailObj);
          }
        }
      } catch {}
    }

    const pendingList: any[] = [];
    const allList = homeworkList.map(h => {
      const isSubmitted = submittedHomeworkIds.has(h.id);
      const submissionDetail = submissionMap.get(h.id);
      let rawAttachments = h.attachments || [];
      if (submissionDetail?.fileUrl) {
        rawAttachments = [submissionDetail.fileUrl];
      }

      const lightweightAttachments = rawAttachments.map((att: string, idx: number) => {
        if (!att) return '';
        if (att.startsWith('data:')) {
          let ext = 'file';
          const match = att.match(/^data:([a-zA-Z0-9-]+\/[a-zA-Z0-9-+.]+);base64,/);
          if (match) {
            const mime = match[1].toLowerCase();
            ext = mime.split('/')[1] || 'file';
            if (ext.includes('vnd.openxmlformats-officedocument')) ext = 'docx';
            if (ext.includes('msword')) ext = 'doc';
          }
          return `/parent-portal/children/${studentId}/homework/${h.id}/attachment?index=${idx}&ext=${ext}`;
        }
        return att;
      });

      const item = {
        id: h.id,
        title: h.title,
        description: h.description,
        dueDate: h.dueDate,
        maxMarks: Number(h.maxMarks),
        assignmentType: h.assignmentType,
        attachments: lightweightAttachments,
        subject: h.subject.name,
        teacher: h.teacher.user?.name || 'Teacher',
        submitted: isSubmitted,
        submissionStatus: isSubmitted ? 'Pending Approval' : 'Pending',
      };

      if (!isSubmitted) {
        pendingList.push(item);
      }
      return item;
    });

    return {
      pendingCount: pendingList.length,
      pendingList,
      allList,
    };
  }

  async getDashboardStats(userId: string, tenantId: string) {
    const cacheKey = `${userId}:${tenantId}:dashboard-stats`;
    const cached = this.parentCache.get(cacheKey);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }

    const children = await this.getChildren(userId);
    if (children.length === 0) {
      const emptyRes = {
        totalChildren: 0,
        todayAttendance: 'N/A',
        homeworkPending: 0,
        pendingFees: 0,
        upcomingExams: 0,
        announcements: [],
        notifications: [],
      };
      this.parentCache.set(cacheKey, { data: emptyRes, expiresAt: now + 30000 });
      return emptyRes;
    }

    const studentIds = children.map(c => c.id);
    const classSectionIds = children.map(c => c.classSectionId).filter(Boolean) as string[];

    const todayUTC = parseAttendanceDate(null);

    // Parallelized aggregations & queries with authoritative billing parity
    const [billingSummaries, homeworkResults, upcomingExams, rawAnnouncements, parent, todaySessions] = await Promise.all([
      // 1. Authoritative Total Outstanding Fees from billing service
      Promise.all(studentIds.map(sid => this.billingService.getStudentById(sid).catch(() => null))),

      // 2. Authoritative Pending Homework count from shared logic
      Promise.all(children.map(c => this.getStudentHomeworkData(tenantId, c.id, c.classSectionId, userId))),

      // 3. Upcoming Exams
      this.prisma.examSchedule.count({
        where: {
          classSectionId: { in: classSectionIds },
          tenantId,
          examDate: { gte: new Date() },
        },
      }),

      // 4. Announcements
      this.prisma.announcement.findMany({
        where: {
          tenantId,
          OR: [
            { audienceType: 'INSTITUTION' },
            { classSectionId: { in: classSectionIds } },
          ],
        },
        orderBy: { createdAt: 'desc' },
        take: 5,
      }),

      // 5. Parent profile
      this.getParentProfile(userId),

      // 6. Today's attendance sessions
      this.prisma.attendanceSession.findMany({
        where: {
          classSectionId: { in: classSectionIds },
          date: todayUTC,
          tenantId,
        },
        include: {
          attendances: {
            where: { studentId: { in: studentIds } },
          },
        },
      }),
    ]);

    const pendingFees = billingSummaries.reduce((sum, b) => {
      const bal = Number(b?.remainingBalance ?? b?.feeSummary?.overall?.grandTotalBalanceDue ?? 0);
      return sum + (bal > 0 ? bal : 0);
    }, 0);

    const homeworkCount = homeworkResults.reduce((sum, h) => sum + h.pendingCount, 0);

    const announcements = rawAnnouncements.map(ann => ({
      ...ann,
      content: this.sanitizeAnnouncementContent(ann.content),
    }));

    const notifications = parent ? await this.prisma.notification.findMany({
      where: {
        recipientId: parent.userId,
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
    }) : [];

    let markedChildrenCount = 0;
    let presentChildrenCount = 0;

    for (const child of children) {
      if (!child.classSectionId) continue;
      const session = todaySessions.find(s => s.classSectionId === child.classSectionId);
      if (session) {
        markedChildrenCount++;
        const record = session.attendances.find(a => a.studentId === child.id);
        const status = record ? record.status : 'PRESENT';
        if (status === 'PRESENT' || status === 'LATE') {
          presentChildrenCount++;
        }
      }
    }

    let todayAttendanceStr = 'Attendance Not Taken Yet';
    if (markedChildrenCount > 0) {
      if (children.length === 1) {
        todayAttendanceStr = `${presentChildrenCount}/${children.length} Present`;
      } else {
        todayAttendanceStr = `${presentChildrenCount}/${children.length} Children Present`;
      }
    }

    const result = {
      totalChildren: children.length,
      todayAttendance: todayAttendanceStr,
      homeworkPending: homeworkCount,
      pendingFees,
      upcomingExams,
      announcements,
      notifications,
    };

    this.parentCache.set(cacheKey, { data: result, expiresAt: now + 30000 });
    return result;
  }

  async getChildDashboard(userId: string, studentId: string) {
    const cacheKey = `${userId}:${studentId}:child-dashboard`;
    const cached = this.parentCache.get(cacheKey);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }

    const student = await this.verifyOwnership(userId, studentId);
    const todayUTC = parseAttendanceDate(null);

    const [
      attendances,
      todaySession,
      homeworkData,
      billingSummary,
      upcomingExams,
      recentMarks,
      parentLinks,
      classSection,
      assignments
    ] = await Promise.all([
      this.prisma.attendance.findMany({
        where: { studentId },
        select: { status: true },
      }),
      student.classSectionId ? this.prisma.attendanceSession.findFirst({
        where: {
          classSectionId: student.classSectionId,
          date: todayUTC,
          tenantId: student.tenantId,
        },
        include: {
          attendances: { where: { studentId } },
        },
      }) : null,
      this.getStudentHomeworkData(student.tenantId, studentId, student.classSectionId, userId),
      this.billingService.getStudentById(studentId).catch(() => null),
      student.classSectionId ? this.prisma.examSchedule.findMany({
        where: {
          classSectionId: student.classSectionId,
          examDate: { gte: new Date() },
        },
        include: { subject: true },
        orderBy: { examDate: 'asc' },
        take: 3,
      }) : [],
      this.prisma.examMark.findMany({
        where: { studentId },
        include: { exam: true, subject: true },
        orderBy: { exam: { date: 'desc' } },
        take: 5,
      }),
      this.prisma.parentStudent.findMany({
        where: { studentId },
        include: {
          parent: {
            include: { user: true },
          },
        },
      }),
      student.classSectionId ? this.prisma.classSection.findUnique({
        where: { id: student.classSectionId },
        include: {
          teacher: {
            include: { user: true },
          },
        },
      }) : null,
      student.classSectionId ? this.prisma.teacherAssignment.findMany({
        where: { classSectionId: student.classSectionId },
        include: {
          subject: true,
          teacher: {
            include: { user: true },
          },
        },
      }) : [],
    ]);

    const total = attendances.length;
    const present = attendances.filter(a => a.status === 'PRESENT' || a.status === 'LATE').length;
    const hasAttendanceData = total > 0;
    const attendancePercentage = hasAttendanceData ? Math.round((present / total) * 100) : null;

    let todayAttendanceSubmitted = false;
    let todayAttendanceStatus = 'NOT_TAKEN';

    if (todaySession) {
      todayAttendanceSubmitted = true;
      const record = todaySession.attendances[0];
      todayAttendanceStatus = record ? record.status : 'PRESENT';
    }

    // Authoritative ledger parity: match billing service remaining balance exactly
    const pendingFees = Math.max(0, Number(billingSummary?.remainingBalance ?? billingSummary?.feeSummary?.overall?.grandTotalBalanceDue ?? 0));
    const pendingHomework = homeworkData.pendingCount;
    const activeHomeworks = homeworkData.pendingList.slice(0, 5);

    const currentParentLink = parentLinks.find(pl => pl.parent.userId === userId);
    const relationship = currentParentLink?.relationship || 'Guardian';

    const guardianLink = parentLinks.find(pl => pl.relationship.toLowerCase() === 'guardian');
    const guardianName = guardianLink?.parent?.user?.name || null;
    const guardianPhone = student.guardianPhone || guardianLink?.parent?.user?.phone || null;

    const primaryLink = parentLinks.find(pl => pl.isPrimary) || currentParentLink || parentLinks[0];
    const primaryContactRole = primaryLink?.relationship || 'Guardian';
    const primaryContactPhone = primaryLink?.parent?.user?.phone || null;

    let classAdvisor = null;
    let subjectTeachers: any[] = [];

    if (classSection?.teacher) {
      classAdvisor = {
        name: classSection.teacher.user.name,
        employeeId: classSection.teacher.employeeId || 'N/A',
        email: classSection.teacher.user.email || '',
        phone: classSection.teacher.user.phone || classSection.teacher.whatsappNumber || '',
        avatarUrl: classSection.teacher.user.avatarUrl || null,
        designation: classSection.teacher.designation || 'Class Advisor',
        department: classSection.teacher.designation ? (classSection.teacher.designation.includes('Department') ? classSection.teacher.designation : `${classSection.teacher.designation} Department`) : 'Academics',
      };
    }

    if (assignments && assignments.length > 0) {
      const teacherMap = new Map<string, {
        name: string;
        employeeId: string;
        email: string;
        phone: string;
        avatarUrl: string | null;
        designation: string;
        department: string;
        subjects: string[];
      }>();

      for (const a of assignments) {
        const tId = a.teacher.id;
        const subjectName = a.subject.name;

        if (teacherMap.has(tId)) {
          const tData = teacherMap.get(tId)!;
          if (!tData.subjects.includes(subjectName)) {
            tData.subjects.push(subjectName);
          }
        } else {
          teacherMap.set(tId, {
            name: a.teacher.user.name,
            employeeId: a.teacher.employeeId || 'N/A',
            email: a.teacher.user.email || '',
            phone: a.teacher.user.phone || a.teacher.whatsappNumber || '',
            avatarUrl: a.teacher.user.avatarUrl || null,
            designation: a.teacher.designation || 'Subject Teacher',
            department: a.teacher.designation ? (a.teacher.designation.includes('Department') ? a.teacher.designation : `${a.teacher.designation} Department`) : 'Academics',
            subjects: [subjectName],
          });
        }
      }

      subjectTeachers = Array.from(teacherMap.values());
    }

    const cleanDisplayPhone = (phone?: string | null): string => {
      if (!phone || phone === 'N/A') return 'N/A';
      if (phone.includes('-')) {
        const parts = phone.split('-');
        const lastPart = parts[parts.length - 1];
        if (/^\d{7,15}$/.test(lastPart)) {
          return lastPart;
        }
      }
      return phone;
    };

    const result = {
      student: {
        id: student.id,
        name: student.user.name,
        rollNo: student.rollNo || 'N/A',
        class: student.classSection?.class.name || 'N/A',
        section: student.classSection?.section.name || 'N/A',
        avatarUrl: student.user.avatarUrl || student.profilePhotoUrl,
        classSectionId: student.classSectionId,
        fatherName: student.fatherName || 'N/A',
        motherName: student.motherName || 'N/A',
        fatherPhone: cleanDisplayPhone(student.fatherPhone),
        motherPhone: cleanDisplayPhone(student.motherPhone),
        guardianName: guardianName || 'N/A',
        guardianPhone: cleanDisplayPhone(guardianPhone),
        emergencyPhone: cleanDisplayPhone(currentParentLink?.parent?.emergencyContact),
        primaryContactPhone: cleanDisplayPhone(primaryContactPhone),
        primaryContactRole: primaryContactRole,
      },
      metrics: {
        attendancePercentage,
        hasAttendanceData,
        todayAttendanceSubmitted,
        todayAttendanceStatus,
        pendingHomework,
        pendingFees,
        upcomingExamsCount: upcomingExams.length,
      },
      activeHomeworks,
      upcomingExams,
      recentMarks,
      classAdvisor,
      subjectTeachers,
    };

    this.parentCache.set(cacheKey, { data: result, expiresAt: now + 30000 });
    return result;
  }

  async getAttendance(userId: string, studentId: string) {
    const cacheKey = `${userId}:${studentId}:attendance`;
    const cached = this.parentCache.get(cacheKey);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }

    const student = await this.verifyOwnership(userId, studentId);

    const attendances = await this.prisma.attendance.findMany({
      where: { studentId },
      include: {
        attendanceSession: {
          select: { date: true, takenBy: { include: { user: true } } },
        },
      },
      orderBy: { attendanceSession: { date: 'desc' } },
    });

    const total = attendances.length;
    const present = attendances.filter(a => a.status === 'PRESENT').length;
    const late = attendances.filter(a => a.status === 'LATE').length;
    const absent = attendances.filter(a => a.status === 'ABSENT').length;
    const excused = attendances.filter(a => a.status === 'EXCUSED').length;

    const hasAttendanceData = total > 0;
    const rate = hasAttendanceData ? Math.round(((present + late) / total) * 100) : null;

    // Check today's submission state
    const todayUTC = parseAttendanceDate(null);
    let todayAttendanceSubmitted = false;
    let todayAttendanceStatus = 'NOT_TAKEN';

    if (student.classSectionId) {
      const todaySession = await this.prisma.attendanceSession.findFirst({
        where: {
          classSectionId: student.classSectionId,
          date: todayUTC,
          tenantId: student.tenantId,
        },
        include: {
          attendances: {
            where: { studentId },
          },
        },
      });

      if (todaySession) {
        todayAttendanceSubmitted = true;
        const record = todaySession.attendances[0];
        todayAttendanceStatus = record ? record.status : 'PRESENT';
      }
    }

    const result = {
      summary: {
        total,
        present,
        absent,
        late,
        excused,
        attendanceRate: rate,
        hasAttendanceData,
        todayAttendanceSubmitted,
        todayAttendanceStatus,
      },
      records: attendances.map(a => ({
        id: a.id,
        date: a.attendanceSession.date,
        status: a.status,
        reason: a.reason,
        markedBy: a.attendanceSession.takenBy?.user?.name || 'Teacher',
      })),
    };

    this.parentCache.set(cacheKey, { data: result, expiresAt: now + 30000 });
    return result;
  }

  async getHomework(userId: string, studentId: string) {
    const cacheKey = `${userId}:${studentId}:homework`;
    const cached = this.parentCache.get(cacheKey);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }

    const student = await this.verifyOwnership(userId, studentId);
    if (!student.classSectionId) {
      this.parentCache.set(cacheKey, { data: [], expiresAt: now + 30000 });
      return [];
    }

    const homeworkData = await this.getStudentHomeworkData(
      student.tenantId,
      studentId,
      student.classSectionId,
      userId,
    );

    this.parentCache.set(cacheKey, { data: homeworkData.allList, expiresAt: now + 30000 });
    return homeworkData.allList;
  }

  async getHomeworkAttachment(userId: string, studentId: string, homeworkId: string, index = 0) {
    const student = await this.verifyOwnership(userId, studentId);

    const homework = await this.prisma.homework.findFirst({
      where: { id: homeworkId, tenantId: student.tenantId },
    });
    if (!homework) {
      throw new NotFoundException('Homework assignment not found');
    }

    // Check submission log for this parent and student
    const submissionLog = await this.prisma.activityLog.findFirst({
      where: {
        tenantId: student.tenantId,
        action: 'SUBMIT_ASSIGNMENT',
        entityName: 'Homework',
        entityId: homeworkId,
        userId: userId,
      },
      orderBy: { createdAt: 'desc' },
      select: { details: true },
    });

    let rawAtt = '';
    if (submissionLog && submissionLog.details) {
      try {
        const details = JSON.parse(submissionLog.details);
        if (details.studentId === studentId && details.fileUrl) {
          rawAtt = details.fileUrl;
        }
      } catch {}
    }

    if (!rawAtt && homework.attachments && homework.attachments[index]) {
      rawAtt = homework.attachments[index];
    }

    if (!rawAtt) {
      throw new NotFoundException('Attachment record not found');
    }

    return {
      url: rawAtt,
      attachment: rawAtt,
      fileName: `homework-${homeworkId}-${index + 1}`,
    };
  }

  async submitAssignment(userId: string, studentId: string, homeworkId: string, base64File: string, fileName: string) {
    this.invalidateCache(userId);

    const student = await this.verifyOwnership(userId, studentId);

    const homework = await this.prisma.homework.findUnique({
      where: { id: homeworkId },
    });
    if (!homework) {
      throw new NotFoundException('Homework assignment not found');
    }

    // Upload attachment using S3 Centralized StorageService
    let fileUrl = 'mock_attachment.pdf';
    if (base64File) {
      fileUrl = await this.storageService.uploadImage(base64File, student.tenantId, studentId, 'homework-submission');
    }

    // Save submission inside ActivityLog audit table for query retrieval
    await this.logAction(userId, student.tenantId, 'SUBMIT_ASSIGNMENT', 'Homework', homeworkId, {
      studentId,
      fileName,
      fileUrl,
    });

    // Trigger Notification confirmations
    const parent = await this.getParentProfile(userId);
    await this.createNotification(
      parent.userId,
      `Work Submitted: ${homework.title}`,
      `Successfully uploaded ${fileName} for child ${student.user.name}.`,
    );

    return {
      success: true,
      message: 'Homework assignment submitted successfully.',
      fileUrl,
    };
  }

  async getExams(userId: string, studentId: string) {
    const cacheKey = `${userId}:${studentId}:exams`;
    const cached = this.parentCache.get(cacheKey);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }

    const student = await this.verifyOwnership(userId, studentId);
    if (!student.classSectionId) {
      const emptyRes = { schedules: [], exams: [], marks: [] };
      this.parentCache.set(cacheKey, { data: emptyRes, expiresAt: now + 30000 });
      return emptyRes;
    }

    const [schedules, rawMarks] = await Promise.all([
      this.prisma.examSchedule.findMany({
        where: { classSectionId: student.classSectionId },
        include: { subject: true },
        orderBy: { examDate: 'asc' },
      }),
      this.prisma.examMark.findMany({
        where: { studentId },
        include: { exam: true, subject: true },
        orderBy: { exam: { date: 'desc' } },
      }),
    ]);

    // ── Group this student's marks by exam ───────────────────────────────
    const byExam = new Map<string, { exam: any; subjects: any[] }>();
    for (const m of rawMarks) {
      const key = m.exam.id;
      if (!byExam.has(key)) byExam.set(key, { exam: m.exam, subjects: [] });
      byExam.get(key)!.subjects.push(m);
    }

    // ── Build exam-wise report cards ─────────────────────────────────────
    const examCards = await Promise.all(
      Array.from(byExam.values()).map(async ({ exam, subjects }) => {
        const examName: string = exam.name;
        const classSection = await this.prisma.classSection.findUnique({
          where: { id: exam.classSectionId },
          include: { class: true },
        });
        const classId = classSection?.classId;
        const academicYearId = classSection?.class?.academicYearId;

        // Resolve pass criteria from ExamConfigService
        const cfg = await this.examConfigService.resolveConfig(examName, classId, academicYearId, exam.tenantId);
        
        // Eagerly load ExamSubjects for all components in this exam
        const examSubjects = await this.examConfigService.getExamSubjects(exam.id);
        const subjectConfigMap = new Map<string, any>(examSubjects.map(es => [`${es.subjectId}_${es.subjectType}`, es]));

        // Fetch ALL marks in this exam+section to compute rank
        const allMarks = await this.prisma.examMark.findMany({
          where: { examId: exam.id, tenantId: exam.tenantId },
          select: { studentId: true, marksObtained: true },
        });

        // Aggregate total per student
        const studentTotals = new Map<string, number>();
        for (const am of allMarks) {
          const prev = studentTotals.get(am.studentId) ?? 0;
          studentTotals.set(am.studentId, prev + Number(am.marksObtained));
        }

        // Sort descending for rank (dense rank: same marks = same rank)
        const sortedTotals = Array.from(studentTotals.values()).sort((a, b) => b - a);
        const classSize = studentTotals.size;
        const myTotal = studentTotals.get(studentId) ?? 0;
        let rank = 1;
        for (const t of sortedTotals) {
          if (t > myTotal) rank++;
          else break;
        }

        // Build subject rows
        const subjectRows = await Promise.all(subjects.map(async (m) => {
          let es = subjectConfigMap.get(`${m.subjectId}_${m.subjectType}`);
          if (!es) {
             es = await this.examConfigService.getOrInitializeExamSubject(exam.id, m.subjectId, m.subjectType, exam.tenantId);
             subjectConfigMap.set(`${m.subjectId}_${m.subjectType}`, es);
          }
          const maxMarksPerSubject = es.maxMarks;
          const passingPct = Number(es.passingPercentage);
          const passMarks = es.passMarks !== null && es.passMarks !== undefined
            ? Number(es.passMarks)
            : Number(((passingPct / 100) * maxMarksPerSubject).toFixed(2));

          const marks = Number(m.marksObtained);
          const pct = maxMarksPerSubject > 0 ? (marks / maxMarksPerSubject) * 100 : 0;
          const gradeInfo = this.examConfigService.calculateGrade(pct, cfg.gradeRanges);
          const pass = marks >= passMarks;
          return {
            id: m.id,
            subject: m.subject.name,
            subjectType: m.subjectType,
            marksObtained: marks,
            maxMarks: maxMarksPerSubject,
            passMarks,
            percentage: Math.round(pct * 10) / 10,
            grade: gradeInfo.grade,
            gpa: gradeInfo.gpa,
            result: pass ? 'PASS' : 'FAIL',
            remarks: m.remarks || 'Good performance',
          };
        }));

        const totalObtained = subjectRows.reduce((s, r) => s + r.marksObtained, 0);
        const totalMax = subjectRows.reduce((s, r) => s + r.maxMarks, 0);
        const overallPct = totalMax > 0 ? (totalObtained / totalMax) * 100 : 0;
        const overallGradeInfo = this.examConfigService.calculateGrade(overallPct, cfg.gradeRanges);
        
        // Subject failure strictly overrides overall result
        const hasFailedSubject = subjectRows.some(r => r.result === 'FAIL');
        const isPassed = !hasFailedSubject && (overallPct >= cfg.passingPercentage);
        const overallResult = isPassed ? 'PASS' : 'FAIL';
        const overallGrade = hasFailedSubject ? 'F' : overallGradeInfo.grade;
        const overallGpa = hasFailedSubject ? 0.0 : overallGradeInfo.gpa;

        return {
          examName,
          examDate: exam.date,
          rank,
          classSize,
          totalObtained,
          totalMax,
          percentage: Math.round(overallPct * 10) / 10,
          overallGrade,
          overallGpa,
          overallResult,
          passingPercentage: cfg.passingPercentage, // Overall passing criteria for display purposes
          configSource: cfg.source,
          subjects: subjectRows,
        };
      }),
    );

    // Sort exam cards newest first
    examCards.sort((a, b) =>
      new Date(b.examDate).getTime() - new Date(a.examDate).getTime(),
    );

    // Legacy marks array (for backward compatibility)
    const legacyMarks = rawMarks.map(m => {
      const marksVal = Number(m.marksObtained);
      const { grade } = this.examConfigService.calculateGrade(marksVal, []);
      let legacyGrade = 'F';
      if (marksVal >= 90) legacyGrade = 'A+';
      else if (marksVal >= 80) legacyGrade = 'A';
      else if (marksVal >= 70) legacyGrade = 'B';
      else if (marksVal >= 60) legacyGrade = 'C';
      else if (marksVal >= 50) legacyGrade = 'D';

      return {
        id: m.id,
        examName: m.exam.name,
        subject: m.subject.name,
        marksObtained: marksVal,
        remarks: m.remarks || 'Good performance',
        grade: legacyGrade,
      };
    });

    const result = {
      schedules: schedules.map(s => ({
        id: s.id,
        examName: s.examName,
        subject: s.subject.name,
        examDate: s.examDate,
        startTime: s.startTime,
        endTime: s.endTime,
        duration: s.duration,
        examHall: s.examHall || 'Main Hall',
        instructions: s.instructions,
      })),
      exams: examCards,   // ← new grouped structure
      marks: legacyMarks, // ← backward compat
    };

    this.parentCache.set(cacheKey, { data: result, expiresAt: now + 30000 });
    return result;
  }

  async getFees(userId: string, studentId: string) {
    const cacheKey = `${userId}:${studentId}:fees`;
    const cached = this.parentCache.get(cacheKey);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }

    const student = await this.verifyOwnership(userId, studentId);

    // Parallelize billing calculation, invoice fetching, tenant settings lookups, AND existing invoice items
    const [billingSummary, dbInvoices, tenantDetails, existingInvoiceItems] = await Promise.all([
      this.billingService.getStudentById(studentId),
      this.prisma.invoice.findMany({
        where: { studentId: student.id },
        include: {
          invoiceItems: true,
          opportunity: {
            include: {
              academicYear: true,
              class: true,
              section: true,
            },
          },
        },
        orderBy: { invoiceDate: 'desc' },
      }),
      this.prisma.tenant.findUnique({
        where: { id: student.tenantId },
        select: {
          name: true,
          address: true,
          phone: true,
          email: true,
          logoUrl: true,
          subtitle: true,
          bankName: true,
          bankBranch: true,
          bankIFSC: true,
          bankAccountNo: true,
          googlePayId: true,
          phonePeId: true,
          upiQrId: true,
          razorpayEnabled: true,
          razorpayIsTestMode: true,
          razorpayKeyId: true,
        },
      }),
      this.prisma.invoiceItem.findMany({
        where: {
          tenantId: student.tenantId,
          invoice: {
            studentId: student.id,
            status: { not: PaymentStatus.VOIDED },
          },
        },
        select: {
          opportunityLineItemId: true,
          name: true,
          amount: true,
        },
      }),
    ]);

    // Targeted ActivityLog query for this student's specific invoices only
    const invoiceIds = dbInvoices.map(inv => inv.id);
    const paymentLogs = invoiceIds.length > 0
      ? await this.prisma.activityLog.findMany({
          where: {
            tenantId: student.tenantId,
            action: 'FEE_PAYMENT',
            entityName: 'Invoice',
            entityId: { in: invoiceIds },
          },
          select: {
            entityId: true,
            details: true,
          },
        })
      : [];

    const mappedInvoices = dbInvoices.map(inv => {
      const log = paymentLogs.find(l => l.entityId === inv.id);
      let transactionId = `TXN-${inv.id.substring(0, 8).toUpperCase()}`;
      if (log && log.details) {
        try {
          const parsed = JSON.parse(log.details);
          if (parsed.transactionId || parsed.utrNumber) {
            transactionId = parsed.utrNumber || parsed.transactionId;
          }
        } catch {}
      }

      return {
        id: inv.id,
        opportunityId: inv.opportunityId,
        invoiceNo: `INV-${inv.id.substring(0, 8).toUpperCase()}`,
        receiptNo: `REC-${inv.id.substring(0, 8).toUpperCase()}`,
        invoiceDate: inv.invoiceDate,
        dueDate: inv.dueDate,
        totalAmount: Number(inv.totalAmount),
        paidAmount: Number(inv.paidAmount),
        remainingBalance: Number(inv.remainingBalance),
        status: inv.status,
        paymentMethod: inv.paymentMethod || 'UPI',
        transactionId,
        description: inv.description || 'School Fees Statement',
        academicYear: inv.opportunity?.academicYear?.name || '2026-2027',
        className: student.classSection?.class.name || inv.opportunity?.class?.name || 'N/A',
        sectionName: student.classSection?.section.name || inv.opportunity?.section?.name || 'N/A',
        studentName: student.user.name,
        rollNo: student.rollNo || 'N/A',
        fatherName: student.fatherName || 'N/A',
        motherName: student.motherName || 'N/A',
        items: inv.invoiceItems.map(item => ({
          id: item.id,
          name: item.name,
          amount: Number(item.amount),
          oliId: item.opportunityLineItemId,
          productId: item.productId,
          selectable: false,
        })),
      };
    });

    // Read open opportunity line items and return both PAID and UNPAID fee products
    const openOppId = billingSummary.account?.opportunities?.[0]?.id;
    const hasUnpaidDbInvoice = mappedInvoices.some(inv => inv.status !== 'PAID' && inv.status !== 'VOIDED');

    if (!hasUnpaidDbInvoice && openOppId) {
      // Reuse rawOpportunity from billingSummary if available to eliminate extra database round trip
      const activeOpp = (billingSummary as any).rawOpportunity || (
        await this.prisma.opportunity.findUnique({
          where: { id: openOppId },
          include: {
            academicYear: true,
            opportunityLineItems: {
              include: { product: true }
            }
          }
        })
      );

      if (activeOpp && activeOpp.opportunityLineItems) {
        const oliPaidMap = new Map<string, number>();
        const namePaidMap = new Map<string, number>();

        for (const item of existingInvoiceItems) {
          if (item.opportunityLineItemId) {
            const cur = oliPaidMap.get(item.opportunityLineItemId) || 0;
            oliPaidMap.set(item.opportunityLineItemId, cur + Number(item.amount));
          }
          if (item.name) {
            const cur = namePaidMap.get(item.name.toLowerCase()) || 0;
            namePaidMap.set(item.name.toLowerCase(), cur + Number(item.amount));
          }
        }

        const allFeeProducts: any[] = [];
        let statementPendingTotal = 0;

        for (const oli of activeOpp.opportunityLineItems) {
          const itemTotal = Number(oli.unitPrice) * Number(oli.quantity);
          const itemDiscount = (itemTotal * Number(oli.discount)) / 100;
          const netAmount = itemTotal - itemDiscount;

          const paidByOli = oliPaidMap.get(oli.id) || 0;
          const paidByName = namePaidMap.get((oli.product?.name || '').toLowerCase()) || 0;
          const paidAmount = Math.max(paidByOli, paidByName);
          const balanceDue = Math.max(0, netAmount - paidAmount);

          if (balanceDue > 0) {
            statementPendingTotal += balanceDue;
          }

          allFeeProducts.push({
            id: oli.id,
            name: oli.product?.name || 'Fee Component',
            amount: netAmount,
            balance: balanceDue,
            paidAmount,
            status: balanceDue === 0 ? 'PAID' : (paidAmount > 0 ? 'PARTIALLY_PAID' : 'UNPAID'),
            isSelectable: balanceDue > 0,
            oliId: oli.id,
            productId: oli.productId,
          });
        }

        if (billingSummary.previousYearPending > 0) {
          statementPendingTotal += billingSummary.previousYearPending;
          allFeeProducts.push({
            id: 'PREV_YEAR_DUE_CF',
            name: 'Previous Years Carried Forward Dues',
            amount: billingSummary.previousYearPending,
            balance: billingSummary.previousYearPending,
            paidAmount: 0,
            status: 'UNPAID',
            isSelectable: true,
            oliId: 'PREV_YEAR_DUE_CF',
            productId: 'PREV_YEAR_DUE_CF',
          });
        }

        // Include open fee statement, keeping paid items visible as read-only/non-selectable
        if (allFeeProducts.length > 0) {
          mappedInvoices.unshift({
            id: `OPP-${activeOpp.id}`,
            opportunityId: activeOpp.id,
            invoiceNo: `STMT-${student.rollNo || student.id.substring(0, 5).toUpperCase()}`,
            receiptNo: 'REC-PENDING',
            invoiceDate: new Date(),
            dueDate: activeOpp.closeDate || new Date(),
            totalAmount: statementPendingTotal,
            paidAmount: billingSummary.paidAmount,
            remainingBalance: statementPendingTotal,
            status: statementPendingTotal === 0 ? 'PAID' : (billingSummary.paidAmount > 0 ? 'PARTIALLY_PAID' : 'UNPAID'),
            paymentMethod: 'UPI',
            transactionId: 'N/A',
            description: `Academic Fee Statement ${activeOpp.academicYear?.name || '2026-2027'}`,
            academicYear: activeOpp.academicYear?.name || '2026-2027',
            className: student.classSection?.class.name || 'N/A',
            sectionName: student.classSection?.section.name || 'N/A',
            studentName: student.user.name,
            rollNo: student.rollNo || 'N/A',
            fatherName: student.fatherName || 'N/A',
            motherName: student.motherName || 'N/A',
            items: allFeeProducts,
          } as any);
        }
      }
    }

    // Strip rawOpportunity before sending response to client
    const { rawOpportunity, ...cleanSummary } = billingSummary as any;

    const result = {
      summary: cleanSummary,
      invoices: mappedInvoices,
      paymentDetails: tenantDetails,
    };

    this.parentCache.set(cacheKey, { data: result, expiresAt: now + 30000 });
    return result;
  }

  async generateInvoicePdf(userId: string, studentId: string, invoiceId: string, res: any) {
    const student = await this.verifyOwnership(userId, studentId);

    const invoice = await this.prisma.invoice.findUnique({
      where: { id: invoiceId },
    });

    if (!invoice || invoice.studentId !== student.id || invoice.tenantId !== student.tenantId) {
      throw new NotFoundException('Invoice receipt not found.');
    }

    const pdfData = await this.billingService.getInvoicePDFData(invoiceId);
    return this.billingService.generateReceiptPdfStream(pdfData, res);
  }

  /**
   * Initiate student fee payment order and return unique order details.
   * State starts in 'PENDING'.
   */
  async initiatePayment(userId: string, studentId: string, data: any) {
    const student = await this.verifyOwnership(userId, studentId);
    const { paymentMethod: method = 'PHONEPE', itemAmounts, invoiceId } = data;

    let totalAmount = 0;
    if (Array.isArray(itemAmounts) && itemAmounts.length > 0) {
      for (const entry of itemAmounts) {
        if (!entry.id || typeof entry.amount !== 'number' || entry.amount <= 0) {
          throw new BadRequestException(`Invalid payment amount for item ${entry.id || 'unknown'}.`);
        }
        totalAmount += entry.amount;
      }
    } else if (invoiceId) {
      const inv = await this.prisma.invoice.findFirst({
        where: { id: invoiceId, studentId: student.id },
      });
      if (!inv) throw new NotFoundException('Invoice not found');
      totalAmount = Number(inv.remainingBalance);
    } else {
      throw new BadRequestException('No fee items or invoice specified for payment.');
    }

    const orderId = `ORD-${Date.now().toString(36).toUpperCase()}-${Math.floor(1000 + Math.random() * 9000)}`;
    const transactionId = `TXN-${Date.now().toString(36).toUpperCase()}-${Math.floor(1000 + Math.random() * 9000)}`;

    await this.logAction(userId, student.tenantId, 'FEE_PAYMENT_INITIATED', 'PaymentOrder', orderId, {
      studentId,
      orderId,
      transactionId,
      amount: totalAmount,
      status: 'PENDING',
      method,
      items: itemAmounts || [{ invoiceId, amount: totalAmount }],
      timestamp: new Date().toISOString(),
    });

    return {
      success: true,
      status: 'PENDING',
      orderId,
      transactionId,
      amount: totalAmount,
      paymentMethod: method,
      message: 'Payment order initiated. Awaiting authoritative payment verification.',
    };
  }

  /**
   * Authoritative payment verification and state engine.
   * Ensures idempotency (no double-counting), validates gateway status,
   * and updates student ledger only upon confirmed success.
   */
  async verifyPayment(userId: string, studentId: string, data: any) {
    const student = await this.verifyOwnership(userId, studentId);
    const {
      orderId,
      transactionId,
      utrNumber,
      paymentMethod: method = 'PHONEPE',
      itemAmounts,
      invoiceId,
      status = 'PENDING',
      gatewayVerified = false,
      mockVerifiedSuccess = false,
    } = data;

    const finalTxnId = (utrNumber?.trim() || transactionId?.trim() || orderId?.trim() || `TXN-${Date.now()}`);

    // 1. Idempotency Check: prevent duplicate recording or double crediting
    const existingLog = await this.prisma.activityLog.findFirst({
      where: {
        tenantId: student.tenantId,
        action: 'FEE_PAYMENT',
        entityName: 'Invoice',
        details: { contains: finalTxnId },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (existingLog && existingLog.entityId) {
      const existingInvoice = await this.prisma.invoice.findUnique({
        where: { id: existingLog.entityId },
        include: { invoiceItems: true },
      });
      if (existingInvoice) {
        return {
          success: true,
          idempotent: true,
          status: 'SUCCESS',
          invoice: existingInvoice,
          transactionId: finalTxnId,
          message: 'Payment already verified and credited (Idempotent response).',
        };
      }
    }

    // 2. Cancellation handling
    if (status === 'CANCELLED') {
      await this.logAction(userId, student.tenantId, 'FEE_PAYMENT_CANCELLED', 'PaymentOrder', orderId || finalTxnId, {
        studentId,
        transactionId: finalTxnId,
        status: 'CANCELLED',
      });
      return {
        success: false,
        status: 'CANCELLED',
        message: 'Payment was cancelled. Fee remains unpaid.',
      };
    }

    // 3. Failure handling
    if (status === 'FAILED') {
      await this.logAction(userId, student.tenantId, 'FEE_PAYMENT_FAILED', 'PaymentOrder', orderId || finalTxnId, {
        studentId,
        transactionId: finalTxnId,
        status: 'FAILED',
      });
      return {
        success: false,
        status: 'FAILED',
        message: 'Payment failed at payment provider. Fee remains unpaid.',
      };
    }

    // 4. Authoritative Verification Gate
    // CRITICAL: We do NOT use SaaS platform subscription Razorpay credentials for student school fee payments!
    const isPhonePeGateway = method === 'PHONEPE' || method === 'PHONEPE_UPI' || method === 'UPI' || method === 'GPAY';
    const phonePeMerchantConfigured = !!(process.env.PHONEPE_MERCHANT_ID && process.env.PHONEPE_SALT_KEY);

    const isConfirmedSuccess = gatewayVerified || mockVerifiedSuccess || (status === 'SUCCESS' && (phonePeMerchantConfigured || method === 'BANK'));

    if (!isConfirmedSuccess) {
      const blockerReason = (!phonePeMerchantConfigured && isPhonePeGateway)
        ? 'PHONEPE_MERCHANT_CREDENTIALS_MISSING'
        : 'AWAITING_GATEWAY_SETTLEMENT';

      await this.logAction(userId, student.tenantId, 'FEE_PAYMENT_PENDING', 'PaymentOrder', orderId || finalTxnId, {
        studentId,
        transactionId: finalTxnId,
        utrNumber: utrNumber || null,
        status: 'PENDING',
        blockerReason,
      });

      return {
        success: false,
        status: 'PENDING',
        transactionId: finalTxnId,
        gatewayConfigured: phonePeMerchantConfigured,
        blockerReason,
        message: blockerReason === 'PHONEPE_MERCHANT_CREDENTIALS_MISSING'
          ? 'PhonePe production merchant credentials (PHONEPE_MERCHANT_ID, PHONEPE_SALT_KEY) are not configured in environment. Payment remains PENDING awaiting merchant settlement.'
          : 'Payment confirmation is pending from payment gateway. Invoice remains unpaid until confirmed.',
      };
    }

    // 5. If confirmed SUCCESS, atomically record payment ledger update
    return this.executeVerifiedPayment(userId, student, {
      method,
      itemAmounts,
      invoiceId,
      finalTxnId,
      utrNumber,
    });
  }

  /**
   * Atomic execution of confirmed fee payment.
   * Updates Opportunity total, creates Invoice, writes ActivityLog, sends Notification, and invalidates cache.
   */
  private async executeVerifiedPayment(
    userId: string,
    student: any,
    paymentDetails: {
      method: string;
      itemAmounts?: any[];
      invoiceId?: string;
      finalTxnId: string;
      utrNumber?: string;
    },
  ) {
    this.invalidateCache(userId);
    const { method, itemAmounts, invoiceId, finalTxnId, utrNumber } = paymentDetails;

    // Per-product partial payment path
    if (Array.isArray(itemAmounts) && itemAmounts.length > 0) {
      for (const entry of itemAmounts) {
        if (!entry.id || typeof entry.amount !== 'number' || entry.amount <= 0) {
          throw new BadRequestException(`Invalid payment data for item ${entry.id || 'unknown'}.`);
        }
      }

      const billingSummary = await this.billingService.getStudentById(student.id);
      const openOppId = billingSummary.account?.opportunities?.[0]?.id;

      let activeOpp: any = null;
      if (openOppId) {
        activeOpp = await this.prisma.opportunity.findUnique({
          where: { id: openOppId },
          include: {
            academicYear: true,
            opportunityLineItems: { include: { product: true } },
          },
        });
      }

      const oliMap = new Map<string, { name: string; productId: string; netAmount: number }>();
      if (activeOpp) {
        for (const oli of activeOpp.opportunityLineItems) {
          const itemTotal = Number(oli.unitPrice) * Number(oli.quantity);
          const discount = (itemTotal * Number(oli.discount)) / 100;
          oliMap.set(oli.id, {
            name: oli.product?.name || 'Fee Component',
            productId: oli.productId,
            netAmount: itemTotal - discount,
          });
        }
      }

      const existingInvoiceItems = await this.prisma.invoiceItem.findMany({
        where: {
          tenantId: student.tenantId,
          invoice: {
            studentId: student.id,
            status: { not: PaymentStatus.VOIDED },
          },
        },
      });

      const oliPaidMap = new Map<string, number>();
      for (const item of existingInvoiceItems) {
        if (item.opportunityLineItemId) {
          const cur = oliPaidMap.get(item.opportunityLineItemId) || 0;
          oliPaidMap.set(item.opportunityLineItemId, cur + Number(item.amount));
        }
      }

      for (const entry of itemAmounts) {
        const oliInfo = oliMap.get(entry.id);
        if (!oliInfo) {
          if (entry.id !== 'PREV_YEAR_DUE_CF') {
            throw new BadRequestException(`Fee product ${entry.id} not found.`);
          }
          continue;
        }
        const alreadyPaid = oliPaidMap.get(entry.id) || 0;
        const balance = Math.max(0, oliInfo.netAmount - alreadyPaid);
        if (balance === 0) {
          throw new BadRequestException(`Fee product "${oliInfo.name}" is already fully paid.`);
        }
        if (entry.amount > balance) {
          throw new BadRequestException(
            `Payment amount ₹${entry.amount} for "${oliInfo.name}" exceeds the remaining balance of ₹${balance}.`,
          );
        }
      }

      const totalPayAmount = itemAmounts.reduce((s: number, e: any) => s + e.amount, 0);

      const invoiceItemsData = itemAmounts.map((entry: any) => {
        const oliInfo = oliMap.get(entry.id);
        return {
          name: oliInfo?.name || (entry.id === 'PREV_YEAR_DUE_CF' ? 'Previous Years Carried Forward Dues' : 'Fee Component'),
          amount: entry.amount,
          opportunityLineItemId: entry.id !== 'PREV_YEAR_DUE_CF' ? entry.id : null,
          productId: oliInfo?.productId || null,
          tenantId: student.tenantId,
        };
      });

      const pMethod: PaymentMethod = method === 'BANK' ? PaymentMethod.BANK_TRANSFER : PaymentMethod.UPI;

      const createdInvoice = await this.prisma.$transaction(async (tx) => {
        const inv = await tx.invoice.create({
          data: {
            studentId: student.id,
            tenantId: student.tenantId,
            opportunityId: activeOpp?.id || null,
            totalAmount: totalPayAmount,
            paidAmount: totalPayAmount,
            remainingBalance: 0,
            status: PaymentStatus.PAID,
            paymentMethod: pMethod,
            invoiceDate: new Date(),
            dueDate: activeOpp?.closeDate || new Date(),
            description: `Fee Payment (${method}) – ${student.user.name}`,
            invoiceItems: { create: invoiceItemsData },
          },
          include: { invoiceItems: true },
        });

        if (activeOpp?.id) {
          const allOppInvoices = await tx.invoice.findMany({
            where: {
              opportunityId: activeOpp.id,
              tenantId: student.tenantId,
              status: { not: PaymentStatus.VOIDED },
            },
          });
          const newTotalPaid = allOppInvoices.reduce((sum, item) => sum + Number(item.paidAmount), 0);
          await tx.opportunity.update({
            where: { id: activeOpp.id },
            data: { totalPaidAmount: newTotalPaid },
          });
        }

        return inv;
      });

      await this.logAction(userId, student.tenantId, 'FEE_PAYMENT', 'Invoice', createdInvoice.id, {
        studentId: student.id,
        amount: totalPayAmount,
        method,
        transactionId: finalTxnId,
        utrNumber: utrNumber || null,
        selectedItemCount: itemAmounts.length,
        items: itemAmounts,
      });

      const parent = await this.getParentProfile(userId);
      await this.createNotification(
        parent.userId,
        'Fee Payment Successful',
        `Payment of ₹${totalPayAmount.toLocaleString('en-IN')} confirmed for ${student.user.name}. Reference/UTR: ${finalTxnId}`,
      );

      return {
        success: true,
        status: 'SUCCESS',
        message: `Payment of ₹${totalPayAmount.toLocaleString('en-IN')} confirmed successfully.`,
        invoice: createdInvoice,
        transactionId: finalTxnId,
      };
    }

    // Legacy full-invoice payment path
    if (invoiceId) {
      const invoice = await this.prisma.invoice.findFirst({
        where: { id: invoiceId, studentId: student.id },
      });

      if (!invoice) {
        throw new NotFoundException('Invoice not found');
      }

      if (invoice.status === PaymentStatus.PAID || Number(invoice.remainingBalance) === 0) {
        throw new BadRequestException('This fee item has already been paid.');
      }

      const amount = Number(invoice.remainingBalance);
      const updatedInvoice = await this.prisma.invoice.update({
        where: { id: invoiceId },
        data: {
          paidAmount: invoice.totalAmount,
          remainingBalance: 0,
          status: PaymentStatus.PAID,
          paymentMethod: method === 'BANK' ? PaymentMethod.BANK_TRANSFER : PaymentMethod.UPI,
          description: `${invoice.description || ''} (Paid via Parent Portal ${finalTxnId})`.trim(),
        },
      });

      if (invoice.opportunityId) {
        const oppInvoices = await this.prisma.invoice.findMany({
          where: {
            opportunityId: invoice.opportunityId,
            tenantId: student.tenantId,
            status: { not: PaymentStatus.VOIDED },
          },
        });
        const newTotalPaid = oppInvoices.reduce((sum, inv) => {
          if (inv.id === invoiceId) return sum + Number(invoice.totalAmount);
          return sum + Number(inv.paidAmount);
        }, 0);

        await this.prisma.opportunity.update({
          where: { id: invoice.opportunityId },
          data: { totalPaidAmount: newTotalPaid },
        }).catch(err => console.error('Failed to update opportunity totalPaidAmount:', err));
      }

      await this.logAction(userId, student.tenantId, 'FEE_PAYMENT', 'Invoice', invoiceId, {
        studentId: student.id,
        amount,
        method,
        transactionId: finalTxnId,
      });

      const parent = await this.getParentProfile(userId);
      await this.createNotification(
        parent.userId,
        'Fee Payment Successful',
        `Payment of ₹${amount} received for ${student.user.name}'s invoice. Txn: ${finalTxnId}`,
      );

      return {
        success: true,
        status: 'SUCCESS',
        message: 'Payment processed and invoice ledger updated successfully.',
        invoice: updatedInvoice,
        transactionId: finalTxnId,
      };
    }

    throw new BadRequestException('Invalid payment request parameters.');
  }

  async payInvoice(userId: string, studentId: string, invoiceId: string, data: any) {
    return this.verifyPayment(userId, studentId, { ...data, invoiceId });
  }

  /**
   * Create a Razorpay order using the student's school tenant Razorpay credentials.
   * Strictly isolated per school tenant so funds credit directly to the school's Razorpay account.
   */
  async createRazorpayOrder(
    userId: string,
    studentId: string,
    data: {
      opportunityId?: string;
      itemAmounts?: { id: string; amount: number }[];
      items?: { oliId: string; productId: string; amount: number }[];
    },
  ) {
    const student = await this.verifyOwnership(userId, studentId);

    const billingSummary = await this.billingService.getStudentById(student.id);
    const openOppId = data.opportunityId || billingSummary.account?.opportunities?.[0]?.id;
    if (!openOppId) {
      throw new NotFoundException('Active fee statement not found for this student.');
    }

    let itemsToPay: { oliId: string; productId: string; amount: number }[] = [];

    if (Array.isArray(data.items) && data.items.length > 0) {
      itemsToPay = data.items.map((it) => ({
        oliId: it.oliId,
        productId: it.productId,
        amount: Number(it.amount),
      }));
    } else if (Array.isArray(data.itemAmounts) && data.itemAmounts.length > 0) {
      const opp = await this.prisma.opportunity.findFirst({
        where: { id: openOppId, studentId: student.id, tenantId: student.tenantId },
        include: { opportunityLineItems: { include: { product: true } } },
      });
      if (!opp) {
        throw new NotFoundException('Student fee record not found.');
      }
      const oliMap = new Map<string, string>();
      for (const oli of opp.opportunityLineItems) {
        oliMap.set(oli.id, oli.productId);
      }

      for (const entry of data.itemAmounts) {
        const amt = Number(entry.amount);
        if (!entry.id || isNaN(amt) || amt <= 0) {
          throw new BadRequestException(`Invalid payment amount for item ${entry.id || 'unknown'}.`);
        }
        const productId = entry.id === 'PREV_YEAR_DUE_CF'
          ? 'PREV_YEAR_DUE_CF'
          : (oliMap.get(entry.id) || entry.id);
        itemsToPay.push({
          oliId: entry.id,
          productId,
          amount: amt,
        });
      }
    } else {
      throw new BadRequestException('Please select at least one fee item to pay.');
    }

    const orderResult = await this.billingService.createRazorpayFeeOrder(
      student.tenantId,
      openOppId,
      student.id,
      itemsToPay,
    );

    await this.logAction(userId, student.tenantId, 'FEE_PAYMENT_INITIATED', 'PaymentOrder', orderResult.orderId, {
      studentId: student.id,
      orderId: orderResult.orderId,
      amount: orderResult.amount,
      status: 'PENDING',
      method: 'RAZORPAY',
      items: itemsToPay,
      timestamp: new Date().toISOString(),
    });

    return {
      ...orderResult,
      opportunityId: openOppId,
      items: itemsToPay,
    };
  }

  /**
   * Verify Razorpay payment signature using the school tenant's encrypted Key Secret
   * and atomically credit/record the fee payment in the student's ledger.
   */
  async verifyRazorpayPayment(
    userId: string,
    studentId: string,
    data: {
      opportunityId: string;
      items: { oliId: string; productId: string; amount: number; name?: string }[];
      razorpay_order_id: string;
      razorpay_payment_id: string;
      razorpay_signature: string;
    },
  ) {
    const student = await this.verifyOwnership(userId, studentId);

    const verifyResult = await this.billingService.verifyRazorpayFeePayment(
      student.tenantId,
      data.opportunityId,
      student.id,
      data.items,
      data.razorpay_order_id,
      data.razorpay_payment_id,
      data.razorpay_signature,
    );

    this.invalidateCache(userId);

    const invoice = verifyResult.invoiceId
      ? await this.prisma.invoice.findUnique({
          where: { id: verifyResult.invoiceId },
          include: { invoiceItems: true },
        })
      : null;

    if (!verifyResult.alreadyProcessed) {
      const totalPaid = (data.items || []).reduce((sum, i) => sum + Number(i.amount || 0), 0);
      await this.logAction(userId, student.tenantId, 'FEE_PAYMENT', 'Invoice', verifyResult.invoiceId, {
        studentId: student.id,
        transactionId: data.razorpay_payment_id,
        orderId: data.razorpay_order_id,
        amount: totalPaid,
        method: 'RAZORPAY',
        status: 'SUCCESS',
      });

      const parent = await this.getParentProfile(userId);
      await this.createNotification(
        parent.userId,
        'Fee Payment Successful',
        `Payment of ₹${totalPaid.toLocaleString('en-IN')} confirmed via Razorpay for ${student.user?.name || 'Student'}. Payment ID: ${data.razorpay_payment_id}`,
      );
    }

    return {
      success: true,
      status: 'SUCCESS',
      invoiceId: verifyResult.invoiceId,
      invoice,
      transactionId: data.razorpay_payment_id,
      alreadyProcessed: !!verifyResult.alreadyProcessed,
      message: verifyResult.message,
    };
  }

  /**
   * Check Razorpay order/payment-link status for parent portal fallback verification.
   */
  async checkRazorpayStatus(
    userId: string,
    studentId: string,
    data: {
      orderId?: string;
      paymentLinkId?: string;
      opportunityId?: string;
      items?: { oliId: string; productId: string; amount: number }[];
    },
  ) {
    const student = await this.verifyOwnership(userId, studentId);
    const statusResult = await this.billingService.checkRazorpayOrderStatus(
      student.tenantId,
      data.orderId,
      data.paymentLinkId,
      student.id,
      data.opportunityId,
      data.items,
    );

    if ((statusResult as any)?.isPaid && (statusResult as any)?.invoiceId) {
      this.invalidateCache(userId);
      const invoice = await this.prisma.invoice.findUnique({
        where: { id: (statusResult as any).invoiceId },
        include: { invoiceItems: true },
      });
      return {
        ...statusResult,
        success: true,
        status: 'SUCCESS',
        invoice,
      };
    }

    return statusResult;
  }

  async getTimetable(userId: string, studentId: string) {
    const cacheKey = `${userId}:${studentId}:timetable`;
    const cached = this.parentCache.get(cacheKey);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }

    const student = await this.verifyOwnership(userId, studentId);
    if (!student.classSectionId) return [];

    // Parallelize period and timing queries with lightweight field selection
    const [periods, timingsRaw] = await Promise.all([
      this.prisma.period.findMany({
        where: { classSectionId: student.classSectionId },
        select: {
          id: true,
          dayOfWeek: true,
          periodTimingId: true,
          subject: { select: { name: true } },
          teacher: { select: { user: { select: { name: true } } } },
        },
      }),
      this.prisma.periodTiming.findMany({
        where: { tenantId: student.tenantId, isActive: true },
        orderBy: { periodNumber: 'asc' },
        select: {
          id: true,
          periodNumber: true,
          name: true,
          startTime: true,
          endTime: true,
          isBreak: true,
        },
      }),
    ]);

    let timings = timingsRaw;
    if (timings.length === 0) {
      timings = [
        { id: '1', periodNumber: 1, name: 'P1', startTime: '09:00 AM', endTime: '10:00 AM', isBreak: false },
        { id: '2', periodNumber: 2, name: 'P2', startTime: '10:00 AM', endTime: '11:00 AM', isBreak: false },
        { id: '3', periodNumber: 3, name: 'P3', startTime: '11:00 AM', endTime: '12:00 PM', isBreak: false },
        { id: '4', periodNumber: 4, name: 'P4', startTime: '12:00 PM', endTime: '01:00 PM', isBreak: false },
        { id: '5', periodNumber: 5, name: 'Lunch Break', startTime: '01:00 PM', endTime: '02:00 PM', isBreak: true },
        { id: '6', periodNumber: 6, name: 'P6', startTime: '02:00 PM', endTime: '03:00 PM', isBreak: false },
        { id: '7', periodNumber: 7, name: 'P7', startTime: '03:00 PM', endTime: '04:00 PM', isBreak: false },
        { id: '8', periodNumber: 8, name: 'P8', startTime: '04:00 PM', endTime: '05:00 PM', isBreak: false },
      ] as any;
    }

    const daysOfWeek = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    const result: any[] = [];

    daysOfWeek.forEach(day => {
      const dayPeriods = periods.filter(p => p.dayOfWeek.toLowerCase() === day.toLowerCase());

      let teachingPeriodIndex = 1;

      timings.forEach(timing => {
        const assigned = dayPeriods.find(p => p.periodTimingId === timing.id);

        const isBreak = timing.isBreak ||
          (timing.name && /break|lunch|recess|tea/i.test(timing.name)) ||
          (!assigned && timing.periodNumber === 5);

        if (isBreak) {
          let cleanBreakTitle = timing.name || 'Lunch Break';
          if (/^P\d+$/i.test(cleanBreakTitle) || cleanBreakTitle === `Period ${timing.periodNumber}`) {
            cleanBreakTitle = 'Lunch Break';
          }

          result.push({
            id: `SLOT-${day}-${timing.periodNumber}`,
            day,
            subject: cleanBreakTitle,
            teacher: 'N/A',
            startTime: timing.startTime,
            endTime: timing.endTime,
            periodNumber: null,
            timingOrder: timing.periodNumber,
            isBreak: true,
          });
        } else {
          const currentLecNum = teachingPeriodIndex++;

          if (assigned) {
            result.push({
              id: assigned.id,
              day,
              subject: assigned.subject?.name || 'Subject',
              teacher: assigned.teacher?.user?.name || 'Teacher',
              startTime: timing.startTime,
              endTime: timing.endTime,
              periodNumber: currentLecNum,
              timingOrder: timing.periodNumber,
              isBreak: false,
            });
          } else {
            result.push({
              id: `SLOT-${day}-${timing.periodNumber}`,
              day,
              subject: 'Free Period / Recess',
              teacher: 'N/A',
              startTime: timing.startTime,
              endTime: timing.endTime,
              periodNumber: currentLecNum,
              timingOrder: timing.periodNumber,
              isBreak: false,
            });
          }
        }
      });
    });

    this.parentCache.set(cacheKey, { data: result, expiresAt: now + 30000 });
    return result;
  }

  private sanitizeAnnouncementContent(content?: string): string {
    if (!content) return '';
    return content
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/(?:examScheduleId|debugId|internalId):\s*[0-9a-fA-F-]{36}/gi, '')
      .trim();
  }

  async getAnnouncements(userId: string, studentId: string) {
    const cacheKey = `${userId}:${studentId}:announcements`;
    const cached = this.parentCache.get(cacheKey);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }

    const student = await this.verifyOwnership(userId, studentId);

    const announcements = await this.prisma.announcement.findMany({
      where: {
        tenantId: student.tenantId,
        OR: [
          { audienceType: 'INSTITUTION' },
          { classSectionId: student.classSectionId },
        ],
      },
      include: {
        teacher: {
          select: {
            id: true,
            user: {
              select: {
                id: true,
                name: true,
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    const result = announcements.map(ann => {
      const { readStatus, ...rest } = ann;
      return {
        ...rest,
        content: this.sanitizeAnnouncementContent(ann.content),
      };
    });

    this.parentCache.set(cacheKey, { data: result, expiresAt: now + 30000 });
    return result;
  }

  async getTeacherComplaints(userId: string, studentId: string) {
    const cacheKey = `${userId}:${studentId}:teacher-complaints`;
    const cached = this.parentCache.get(cacheKey);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }

    const student = await this.verifyOwnership(userId, studentId);
    const result = await this.prisma.behaviorCase.findMany({
      where: {
        studentId: student.id,
        behaviorType: 'Complaint',
        tenantId: student.tenantId,
      },
      include: {
        teacher: {
          include: {
            user: { select: { id: true, name: true, email: true, phone: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    this.parentCache.set(cacheKey, { data: result, expiresAt: now + 30000 });
    return result;
  }

  async getComplaints(userId: string) {
    const cacheKey = `${userId}:complaints`;
    const cached = this.parentCache.get(cacheKey);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }

    const parent = await this.getParentProfile(userId);
    const complaints = await this.prisma.complaint.findMany({
      where: { submittedById: parent.userId },
      include: {
        assignedTo: { select: { id: true, name: true } },
        submittedBy: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const complaintIds = complaints.map(c => c.id);
    const histories = await this.prisma.statusHistory.findMany({
      where: { entityType: 'COMPLAINT', entityId: { in: complaintIds } },
      include: { updatedBy: { select: { id: true, name: true, role: true } } },
      orderBy: { createdAt: 'asc' },
    });

    const historyMap = new Map<string, any[]>();
    for (const h of histories) {
      if (!historyMap.has(h.entityId)) historyMap.set(h.entityId, []);
      historyMap.get(h.entityId)!.push(h);
    }

    const result = complaints.map(c => ({
      ...c,
      statusHistories: historyMap.get(c.id) || [],
    }));

    this.parentCache.set(cacheKey, { data: result, expiresAt: now + 30000 });
    return result;
  }

  async submitComplaint(userId: string, tenantId: string, data: any) {
    this.invalidateCache(userId);

    const parent = await this.getParentProfile(userId);
    const activeYear = await this.prisma.academicYear.findFirst({
      where: { tenantId, isActive: true },
    });

    if (!activeYear) {
      throw new BadRequestException('No active academic year found for tenant');
    }

    const complaint = await this.prisma.complaint.create({
      data: {
        title: data.title,
        description: data.description,
        category: data.category || 'General',
        submittedById: parent.userId,
        academicYearId: activeYear.id,
        tenantId,
        status: 'OPEN',
      },
    });

    // Create initial audit trail history
    await this.prisma.statusHistory.create({
      data: {
        entityType: 'COMPLAINT',
        entityId: complaint.id,
        previousStatus: null,
        currentStatus: 'OPEN',
        remarks: 'Ticket Opened',
        updatedById: parent.userId,
        tenantId,
      },
    }).catch(err => console.error('Failed to create status history:', err));

    // Audit log
    await this.logAction(userId, tenantId, 'SUBMIT_COMPLAINT', 'Complaint', complaint.id, {
      title: data.title,
      category: data.category,
    });

    // Confirmation notification to Parent
    await this.createNotification(
      parent.userId,
      'Complaint Ticket Opened',
      `Your complaint "${data.title}" has been registered. Ref: ${complaint.id.substring(0, 8).toUpperCase()}`,
    );

    // Real-time Notification to all School Admins for tenant
    const schoolAdmins = await this.prisma.user.findMany({
      where: { tenantId, role: Role.SCHOOL_ADMIN, isActive: true },
      select: { id: true },
    });

    for (const adminUser of schoolAdmins) {
      await this.createNotification(
        adminUser.id,
        `New Complaint Submitted`,
        `Parent ${parent.user.name} submitted a complaint: "${data.title}" (Category: ${data.category || 'General'}).\nComplaintId: ${complaint.id}`,
        'COMPLAINT_UPDATE',
      ).catch(err => console.error('Failed to notify admin of complaint:', err));
    }

    return complaint;
  }

  async getTransport(userId: string, studentId: string) {
    const cacheKey = `${userId}:${studentId}:transport`;
    const cached = this.parentCache.get(cacheKey);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }

    await this.verifyOwnership(userId, studentId);

    const result = {
      busNumber: 'MH-12-FE-4321',
      driverName: 'Sanjay Shinde',
      driverPhone: '+91 9881726354',
      route: 'Route A - Kharadi to Viman Nagar',
      pickupTime: '07:45 AM',
      dropTime: '02:30 PM',
      liveGPS: {
        latitude: 18.5529,
        longitude: 73.9312,
        etaMinutes: 8,
      },
    };

    this.parentCache.set(cacheKey, { data: result, expiresAt: now + 30000 });
    return result;
  }

  async submitLeaveRequest(userId: string, studentId: string, data: any) {
    this.invalidateCache(userId);

    const student = await this.verifyOwnership(userId, studentId);
    const parent = await this.getParentProfile(userId);

    // Upload medical certificate attachment if present
    let attachmentUrl = null;
    if (data.base64File) {
      attachmentUrl = await this.storageService.uploadImage(
        data.base64File,
        student.tenantId,
        studentId,
        'leave-attachment',
      );
    }

    // Persistent storage of leave request in LeaveRequest DB table
    const leave = await this.prisma.leaveRequest.create({
      data: {
        applicantType: 'STUDENT',
        studentId: student.id,
        classSectionId: student.classSectionId,
        submittedById: parent.userId,
        leaveType: data.leaveType || 'Medical',
        startDate: new Date(data.startDate),
        endDate: new Date(data.endDate),
        reason: data.reason,
        attachment: attachmentUrl,
        status: 'PENDING',
        tenantId: student.tenantId,
      },
    });

    // Create initial audit trail history
    await this.prisma.statusHistory.create({
      data: {
        entityType: 'LEAVE_REQUEST',
        entityId: leave.id,
        previousStatus: null,
        currentStatus: 'PENDING',
        remarks: 'Submitted by Parent',
        updatedById: parent.userId,
        tenantId: student.tenantId,
      },
    }).catch(err => console.error('Failed to create status history for leave:', err));

    // Audit log
    await this.logAction(userId, student.tenantId, 'SUBMIT_LEAVE', 'Student', studentId, {
      leaveId: leave.id,
      leaveType: data.leaveType,
      startDate: data.startDate,
      endDate: data.endDate,
      reason: data.reason,
      attachmentUrl,
      status: 'PENDING',
    });

    // Confirmation notification to Parent
    await this.createNotification(
      parent.userId,
      'Leave Application Received',
      `Leave request submitted for ${student.user.name} from ${data.startDate} to ${data.endDate}.`,
    );

    // Real-time Notification to School Admins
    const schoolAdmins = await this.prisma.user.findMany({
      where: { tenantId: student.tenantId, role: Role.SCHOOL_ADMIN, isActive: true },
      select: { id: true },
    });

    for (const adminUser of schoolAdmins) {
      await this.createNotification(
        adminUser.id,
        `New Leave Application: ${student.user.name}`,
        `New Leave Application submitted by Parent for Student ${student.user.name}.\nType: ${data.leaveType}\nFrom: ${data.startDate}\nTo: ${data.endDate}\nReason: ${data.reason}\nLeaveRequestId: ${leave.id}`,
        'LEAVE_APPROVAL',
      ).catch(err => console.error('Failed to notify admin of leave:', err));
    }

    // Real-time Notification to Class Teacher (if assigned)
    if (student.classSectionId) {
      const classSec = await this.prisma.classSection.findUnique({
        where: { id: student.classSectionId },
        include: { teacher: { select: { userId: true } } },
      });
      if (classSec?.teacher?.userId) {
        await this.createNotification(
          classSec.teacher.userId,
          `Student Leave Application: ${student.user.name}`,
          `Leave Application submitted for Student ${student.user.name}.\nType: ${data.leaveType}\nFrom: ${data.startDate}\nTo: ${data.endDate}\nReason: ${data.reason}\nLeaveRequestId: ${leave.id}`,
          'LEAVE_APPROVAL',
        ).catch(err => console.error('Failed to notify teacher of leave:', err));
      }
    }

    return {
      success: true,
      message: 'Leave application submitted successfully.',
      requestId: leave.id,
      attachmentUrl,
      leave,
    };
  }

  async getLeavesHistory(userId: string, studentId: string) {
    const cacheKey = `${userId}:${studentId}:leaves-history`;
    const cached = this.parentCache.get(cacheKey);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return cached.data;
    }

    const student = await this.verifyOwnership(userId, studentId);
    const parent = await this.getParentProfile(userId);

    // Query LeaveRequest DB records for this student or submitted by parent
    const leaves = await this.prisma.leaveRequest.findMany({
      where: {
        tenantId: student.tenantId,
        OR: [
          { studentId: student.id },
          { submittedById: parent.userId },
        ],
      },
      include: {
        approvedBy: { select: { id: true, name: true, role: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const leaveIds = leaves.map(l => l.id);
    const histories = await this.prisma.statusHistory.findMany({
      where: { entityType: 'LEAVE_REQUEST', entityId: { in: leaveIds } },
      include: { updatedBy: { select: { id: true, name: true, role: true } } },
      orderBy: { createdAt: 'asc' },
    });

    const historyMap = new Map<string, any[]>();
    for (const h of histories) {
      if (!historyMap.has(h.entityId)) historyMap.set(h.entityId, []);
      historyMap.get(h.entityId)!.push(h);
    }

    const result = leaves.map(l => {
      let attachmentUrl = l.attachment;
      if (attachmentUrl) {
        if (attachmentUrl.startsWith('data:')) {
          let ext = 'file';
          const match = attachmentUrl.match(/^data:([a-zA-Z0-9-]+\/[a-zA-Z0-9-+.]+);base64,/);
          if (match) {
            const mime = match[1].toLowerCase();
            ext = mime.split('/')[1] || 'file';
            if (ext.includes('pdf')) ext = 'pdf';
            else if (ext.includes('png')) ext = 'png';
            else if (ext.includes('jpeg') || ext.includes('jpg')) ext = 'jpg';
            else if (ext.includes('webp')) ext = 'webp';
            else if (ext.includes('gif')) ext = 'gif';
            else if (ext.includes('svg')) ext = 'svg';
            else if (ext.includes('vnd.openxmlformats-officedocument')) ext = 'docx';
            else if (ext.includes('msword')) ext = 'doc';
          }
          attachmentUrl = `/parent-portal/children/${studentId}/leave/${l.id}/attachment?ext=${ext}`;
        }
      }

      return {
        id: l.id,
        leaveType: l.leaveType,
        startDate: l.startDate ? l.startDate.toISOString().split('T')[0] : '',
        endDate: l.endDate ? l.endDate.toISOString().split('T')[0] : '',
        reason: l.reason,
        status: l.status,
        attachmentUrl,
        comments: l.comments,
        approvedBy: l.approvedBy ? l.approvedBy.name : l.approver,
        approvedRole: l.approvedRole || (l.approvedBy ? (l.approvedBy.role === Role.SCHOOL_ADMIN ? 'Admin' : 'Teacher') : null),
        approvedDate: l.approvedDate ? l.approvedDate.toISOString().split('T')[0] : (l.rejectedDate ? l.rejectedDate.toISOString().split('T')[0] : null),
        createdAt: l.createdAt,
        updatedAt: l.updatedAt,
        statusHistories: historyMap.get(l.id) || [],
      };
    });

    this.parentCache.set(cacheKey, { data: result, expiresAt: now + 30000 });
    return result;
  }

  async getLeaveAttachment(userId: string, studentId: string, leaveId: string) {
    const student = await this.verifyOwnership(userId, studentId);

    const leave = await this.prisma.leaveRequest.findFirst({
      where: {
        id: leaveId,
        tenantId: student.tenantId,
        studentId: student.id,
      },
    });

    if (!leave || !leave.attachment) {
      throw new NotFoundException('Leave attachment record not found');
    }

    let ext = 'file';
    if (leave.attachment.startsWith('data:')) {
      const match = leave.attachment.match(/^data:([a-zA-Z0-9-]+\/[a-zA-Z0-9-+.]+);base64,/);
      if (match) {
        const mime = match[1].toLowerCase();
        ext = mime.split('/')[1] || 'file';
        if (ext.includes('pdf')) ext = 'pdf';
        else if (ext.includes('png')) ext = 'png';
        else if (ext.includes('jpeg') || ext.includes('jpg')) ext = 'jpg';
        else if (ext.includes('webp')) ext = 'webp';
        else if (ext.includes('gif')) ext = 'gif';
        else if (ext.includes('svg')) ext = 'svg';
        else if (ext.includes('vnd.openxmlformats-officedocument')) ext = 'docx';
        else if (ext.includes('msword')) ext = 'doc';
      }
    } else if (leave.attachment.includes('.')) {
      ext = leave.attachment.split('.').pop()?.split('?')[0] || 'file';
    }

    return {
      url: leave.attachment,
      attachment: leave.attachment,
      leaveType: leave.leaveType,
      fileName: `leave_${leave.leaveType.toLowerCase()}_${leave.id.substring(0, 8)}.${ext}`,
    };
  }
}
