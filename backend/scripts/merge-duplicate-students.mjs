#!/usr/bin/env node
/**
 * Merges duplicate student records.
 *
 * Registration used to create a new Student row every time a child signed up,
 * so one child can hold several records with their practice split across them.
 * The teacher dashboard lists records rather than children, so it shows only
 * part of a child's work. This moves each child's assessments onto a single
 * record and deletes the emptied ones.
 *
 *   node scripts/merge-duplicate-students.mjs              # dry run, writes nothing
 *   node scripts/merge-duplicate-students.mjs --apply      # perform the merge
 *   node scripts/merge-duplicate-students.mjs --undo <journal.json>
 *
 * --apply writes a journal file first, naming every row it moves and every
 * record it deletes, so the merge can be reversed with --undo.
 *
 * What it will NOT merge, because the records may be different children:
 *   - the same name on two different roll numbers in one class
 *   - records in different classes, whatever the name
 * Those are listed under "left alone" for someone who knows the class to judge.
 */
import fs from "fs";
import path from "path";
import dotenv from "dotenv";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";

dotenv.config({ path: path.resolve(process.cwd(), ".env"), quiet: true });
dotenv.config({ path: path.resolve(process.cwd(), "../.env"), quiet: true });

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const undoAt = args.indexOf("--undo");
const UNDO_FILE = undoAt !== -1 ? args[undoAt + 1] : null;

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is not set. Run this from the backend directory.");
  process.exit(1);
}

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }),
});

// Names are compared case- and spacing-insensitively. Roll numbers are also
// stripped of a trailing dot, because the data holds both "1" and "1." in the
// same class. Only the comparison is normalised; stored values are untouched.
const normName = (s) => (s || "").trim().toLowerCase().replace(/\s+/g, " ");
const normRoll = (s) => (s || "").trim().toLowerCase().replace(/\.+$/, "");

async function plan() {
  const students = await prisma.student.findMany({
    include: { _count: { select: { assessment: true } } },
  });

  // Group by class and name first; roll numbers decide what happens inside.
  const groups = new Map();
  for (const s of students) {
    const key = `${s.code}|${normName(s.name)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }

  const merges = [];
  const skipped = [];

  for (const [key, records] of groups) {
    if (records.length < 2) continue;

    const rolls = new Set(records.map((r) => normRoll(r.roll_number)).filter(Boolean));

    // Two or more different roll numbers under one name: these may well be two
    // children who happen to share a first name, so do not touch them.
    if (rolls.size > 1) {
      skipped.push({ key, reason: "same name on different roll numbers", records });
      continue;
    }

    // Keep the record holding the most practice; oldest wins a tie, which is
    // also what sign-in picks, so the child keeps landing on the same record.
    const sorted = [...records].sort(
      (a, b) =>
        b._count.assessment - a._count.assessment ||
        a.time_created.getTime() - b.time_created.getTime(),
    );
    const keep = sorted[0];
    const drop = sorted.slice(1);

    // The surviving record should carry the tidiest spelling of the roll
    // number in the group: the kept record may be the one written "6." rather
    // than "6", and sign-in matches roll numbers literally, so leaving the
    // malformed one would stop the child finding themselves.
    const rollsRaw = records.map((r) => r.roll_number.trim()).filter(Boolean);
    const preferredRoll =
      rollsRaw.find((r) => r === normRoll(r)) ?? rollsRaw[0] ?? null;

    merges.push({
      keepId: keep.id,
      keepName: keep.name,
      keepRoll: preferredRoll ?? keep.roll_number,
      code: keep.code,
      rollToAdopt:
        preferredRoll && preferredRoll !== keep.roll_number.trim() ? preferredRoll : null,
      dropIds: drop.map((d) => d.id),
      rowsMoving: drop.reduce((a, d) => a + d._count.assessment, 0),
      before: records.map((r) => r._count.assessment),
    });
  }

  return { merges, skipped, total: students.length };
}

async function main() {
  if (UNDO_FILE) return undo();

  const { merges, skipped, total } = await plan();
  const recordsRemoved = merges.reduce((a, m) => a + m.dropIds.length, 0);
  const rowsMoving = merges.reduce((a, m) => a + m.rowsMoving, 0);

  console.log(`student records in total:       ${total}`);
  console.log(`children with duplicate records: ${merges.length}`);
  console.log(`records that would be deleted:   ${recordsRemoved}`);
  console.log(`assessments that would move:     ${rowsMoving}`);
  console.log(`groups left alone for review:    ${skipped.length}\n`);

  const interesting = merges.filter((m) => m.rowsMoving > 0).sort((a, b) => b.rowsMoving - a.rowsMoving);
  console.log(`children whose visible history changes: ${interesting.length}`);
  for (const m of interesting.slice(0, 12)) {
    console.log(`  ${m.keepName.slice(0, 20).padEnd(20)} roll ${String(m.keepRoll || "-").padEnd(5)} ${JSON.stringify(m.before)} -> ${m.before.reduce((a, b) => a + b, 0)}`);
  }
  if (interesting.length > 12) console.log(`  ... and ${interesting.length - 12} more`);

  if (skipped.length) {
    console.log(`\nleft alone (same name, different roll numbers):`);
    for (const s of skipped.slice(0, 6)) {
      console.log(`  ${s.records[0].name.slice(0, 20).padEnd(20)} rolls=[${s.records.map((r) => r.roll_number || "∅").join(", ")}] paragraphs=[${s.records.map((r) => r._count.assessment).join(", ")}]`);
    }
    if (skipped.length > 6) console.log(`  ... and ${skipped.length - 6} more`);
  }

  if (!APPLY) {
    console.log(`\nDry run. Nothing was written. Re-run with --apply to perform the merge.`);
    return;
  }

  // Journal first, so the merge can be undone even if it fails part way.
  const journalPath = path.resolve(
    process.cwd(),
    `merge-journal-${new Date().toISOString().replace(/[:.]/g, "-")}.json`,
  );
  const journal = { createdAt: new Date().toISOString(), moves: [] };

  let movedRows = 0;
  let deleted = 0;

  for (const m of merges) {
    // One transaction per child: a failure leaves that child untouched rather
    // than half-merged, and the journal already records what came before.
    await prisma.$transaction(async (tx) => {
      const moving = await tx.assessmentStudent.findMany({
        where: { student_id: { in: m.dropIds } },
        select: { id: true, student_id: true },
      });

      const dropped = await tx.student.findMany({
        where: { id: { in: m.dropIds } },
      });

      journal.moves.push({
        keepId: m.keepId,
        assessments: moving.map((a) => ({ id: a.id, from: a.student_id })),
        deletedStudents: dropped.map((d) => ({
          id: d.id,
          name: d.name,
          roll_number: d.roll_number,
          code: d.code,
          time_created: d.time_created.toISOString(),
        })),
        rollAdopted: m.rollToAdopt ?? null,
        rollBefore: m.rollToAdopt ? (await tx.student.findUnique({ where: { id: m.keepId }, select: { roll_number: true } }))?.roll_number ?? null : null,
      });

      if (moving.length > 0) {
        await tx.assessmentStudent.updateMany({
          where: { student_id: { in: m.dropIds } },
          data: { student_id: m.keepId },
        });
      }
      if (m.rollToAdopt) {
        await tx.student.update({ where: { id: m.keepId }, data: { roll_number: m.rollToAdopt } });
      }
      await tx.student.deleteMany({ where: { id: { in: m.dropIds } } });

      movedRows += moving.length;
      deleted += dropped.length;
    });

    fs.writeFileSync(journalPath, JSON.stringify(journal, null, 2), "utf8");
  }

  console.log(`\nmerged. assessments moved: ${movedRows}, records deleted: ${deleted}`);
  console.log(`journal: ${journalPath}`);
  console.log(`to reverse: node scripts/merge-duplicate-students.mjs --undo ${journalPath}`);
}

async function undo() {
  const journal = JSON.parse(fs.readFileSync(UNDO_FILE, "utf8"));
  let restored = 0;
  let movedBack = 0;

  for (const move of journal.moves) {
    await prisma.$transaction(async (tx) => {
      // Recreate the deleted records with their original ids, then point their
      // assessments back at them.
      for (const s of move.deletedStudents) {
        await tx.student.upsert({
          where: { id: s.id },
          create: {
            id: s.id,
            name: s.name,
            roll_number: s.roll_number,
            code: s.code,
            time_created: new Date(s.time_created),
          },
          update: {},
        });
        restored++;
      }
      for (const a of move.assessments) {
        await tx.assessmentStudent.update({ where: { id: a.id }, data: { student_id: a.from } });
        movedBack++;
      }
      if (move.rollAdopted && move.rollBefore !== null && move.rollBefore !== undefined) {
        await tx.student.update({ where: { id: move.keepId }, data: { roll_number: move.rollBefore } });
      }
    });
  }

  console.log(`undo complete. records restored: ${restored}, assessments moved back: ${movedBack}`);
}

main()
  .catch((e) => {
    console.error("\nfailed:", e?.message ?? e);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
