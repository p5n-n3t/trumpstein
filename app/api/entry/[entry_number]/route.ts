import { NextRequest, NextResponse } from "next/server";
import { sql } from "@/lib/neonClient";

export const dynamic = 'force-dynamic';

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ entry_number: string }> }
) {
  try {
    const { entry_number } = await params;
    const entryNum = Number(entry_number);

    if (!/^\d+$/.test(entry_number) || !Number.isInteger(entryNum) || entryNum <= 0) {
      return NextResponse.json(
        { error: "Invalid entry number" },
        { status: 400 }
      );
    }

    // Keep the existing view projection and add optional descriptions from
    // the base table without naming columns that may be absent from the view.
    const entryRows = await sql`
      SELECT
        view_entry.*,
        to_jsonb(base_entry) ->> 'description_medium' AS base_description_medium,
        to_jsonb(base_entry) ->> 'description_long' AS base_description_long
      FROM ai_complete_trump_data AS view_entry
      LEFT JOIN public.trump_entries AS base_entry USING (entry_number)
      WHERE view_entry.entry_number = ${entryNum}
      LIMIT 1
    `;

    if (!entryRows || entryRows.length === 0) {
      return NextResponse.json(
        { error: "Entry not found" },
        { status: 404 }
      );
    }

    const { base_description_medium, base_description_long, ...entryFields } = entryRows[0];
    const entry = {
      ...entryFields,
      description_medium: typeof base_description_medium === "string"
        ? base_description_medium
        : typeof entryFields.description_medium === "string" ? entryFields.description_medium : null,
      description_long: typeof base_description_long === "string"
        ? base_description_long
        : typeof entryFields.description_long === "string" ? entryFields.description_long : null,
    };

    const [sources, navigationRows] = await Promise.all([
      sql`
        SELECT DISTINCT ON (url)
          url,
          title,
          publisher,
          source_type
        FROM trump_sources
        WHERE entry_number = ${entryNum}
          AND url IS NOT NULL
          AND btrim(url) <> ''
        ORDER BY url, source_id
      `,
      sql`
        SELECT
          (
            SELECT entry_number
            FROM ai_complete_trump_data
            WHERE entry_number < ${entryNum}
            ORDER BY entry_number DESC
            LIMIT 1
          ) AS previous,
          (
            SELECT entry_number
            FROM ai_complete_trump_data
            WHERE entry_number > ${entryNum}
            ORDER BY entry_number ASC
            LIMIT 1
          ) AS next
      `,
    ]);

    // Keep entry fields at the top level: Trumpstein's inline citation preview
    // consumes title/synopsis/danger from this public endpoint.
    return NextResponse.json(
      {
        ...entry,
        sources,
        navigation: {
          previous: navigationRows[0]?.previous ? Number(navigationRows[0].previous) : null,
          next: navigationRows[0]?.next ? Number(navigationRows[0].next) : null,
        },
      },
      {
        headers: {
          'Cache-Control': 'public, s-maxage=300, stale-while-revalidate=900',
        },
      },
    );
  } catch (error) {
    console.error("Error fetching entry:", error);
    return NextResponse.json(
      { error: "Failed to fetch entry" },
      { status: 500 }
    );
  }
}
