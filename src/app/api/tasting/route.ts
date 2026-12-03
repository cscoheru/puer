import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/admin-auth";
import { generateSlideshowVideo } from "@/lib/slideshow-video";
import { sanitizeHtml } from "@/lib/sanitize";
import { getClientIP } from "@/lib/rate-limit";
import { screenMarkupRisk } from "@/lib/markup-risk-screen";
import { z } from "zod";

// Slideshow generation may take ~30s; default route timeout is 10s.
export const maxDuration = 60;

// Tasting notes are admin-only (per product decision). POST creates a new note.
const tastingSchema = z.object({
  title: z.string().min(1).max(200),
  content: z.string().min(1),
  summary: z.string().max(500).optional(),
  teaId: z.string().min(1),
  appearance: z.number().int().min(0).max(10).optional(),
  color: z.number().int().min(0).max(10).optional(),
  aroma: z.number().int().min(0).max(10).optional(),
  taste: z.number().int().min(0).max(10).optional(),
  aftertaste: z.number().int().min(0).max(10).optional(),
  brewMethod: z.string().max(20).optional(),
  waterTemp: z.number().int().min(0).max(100).optional(),
  teaWeight: z.string().max(20).optional(),
  steepCount: z.number().int().min(0).max(50).optional(),
  images: z.array(z.string()).default([]),
});

export async function POST(req: NextRequest) {
  const { session, error } = await requireAdmin();
  if (error) return error;

  const body = await req.json();
  const data = tastingSchema.parse(body);

  const tea = await prisma.tea.findUnique({ where: { id: data.teaId } });
  if (!tea) {
    return NextResponse.json({ error: "茶品不存在" }, { status: 400 });
  }

  // 写入即消毒：茶记正文同样会进详情页/分享卡/LLM 管线，不只靠渲染层。
  // 结构扫描扫原始输入（消毒会削掉载荷特征）；kind 区分新建与编辑。
  const safeContent = sanitizeHtml(data.content);
  screenMarkupRisk(`${data.title}\n${data.content}`, {
    userId: session.user.id,
    ip: getClientIP(req),
    route: "/api/tasting",
    kind: "admin_create_markup_risk",
  });

  // Create note first so it persists even if video generation fails
  const note = await prisma.tastingNote.create({
    data: {
      title: data.title,
      content: safeContent,
      summary: data.summary,
      teaId: data.teaId,
      appearance: data.appearance,
      color: data.color,
      aroma: data.aroma,
      taste: data.taste,
      aftertaste: data.aftertaste,
      brewMethod: data.brewMethod,
      waterTemp: data.waterTemp,
      teaWeight: data.teaWeight,
      steepCount: data.steepCount,
      images: data.images,
      authorId: session.user.id,
      source: "manual",
    },
  });

  // Generate slideshow video if enough images (≥4); failure is non-blocking
  if (data.images.length >= 4) {
    const result = await generateSlideshowVideo(data.images);
    if (result) {
      await prisma.tastingNote.update({
        where: { id: note.id },
        data: { videoUrl: result.videoUrl },
      });
    }
  }

  // Re-fetch to include videoUrl
  const finalNote = await prisma.tastingNote.findUnique({ where: { id: note.id } });
  return NextResponse.json(finalNote, { status: 201 });
}
