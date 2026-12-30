import fs from "fs"; import path from "path"; import dotenv from "dotenv";
import { PrismaClient } from "@prisma/client"; import { PrismaPg } from "@prisma/adapter-pg";
dotenv.config({ path: path.resolve(process.cwd(), ".env"), quiet: true });
const p = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
const students = await p.student.count();
const assess = await p.assessmentStudent.count();
const teacherAssess = await p.assessment.count();
// Per-assessment id -> student_id, so the merge can be checked row by row.
const rows = await p.assessmentStudent.findMany({ select: { id: true, student_id: true } });
const snap = { at: new Date().toISOString(), students, assess, teacherAssess,
               ids: rows.map(r => r.id).sort() };
fs.writeFileSync(process.argv[2], JSON.stringify(snap), "utf8");
console.log(`students=${students} assessmentStudent=${assess} assessment=${teacherAssess}`);
await p.$disconnect();
