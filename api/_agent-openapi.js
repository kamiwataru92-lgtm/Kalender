// AIエージェント（Muse など）向けの API 説明（OpenAPI 3.1）
// GET /api/agent/openapi で返す。エージェントはこれを読んでコネクタを作る。

export function openApiSpec(origin) {
  const date = { type: "string", format: "date", description: "日付（日本時間, YYYY-MM-DD）" };
  const externalId = {
    type: "string",
    maxLength: 200,
    description:
      "元の情報を表す一意なID（例：Gmailのメッセージ ID + 番号、ポータルのお知らせID）。" +
      "同じ externalId で送り直すと追加ではなく更新になるので、重複を防げる。必ず付けることを推奨。"
  };
  const source = {
    type: "string",
    maxLength: 20,
    description: "情報の出どころ（例：Gmail、ポータル、Moodle）。Kalenderの画面に小さく表示される。"
  };
  const del = {
    type: "boolean",
    description: "true にすると、その externalId の項目を削除する（休講・中止になった予定など）。"
  };
  const result = {
    type: "object",
    properties: {
      added: { type: "integer" },
      updated: { type: "integer" },
      deleted: { type: "integer" },
      unchanged: { type: "integer" },
      errors: { type: "integer" },
      results: {
        type: "array",
        items: {
          type: "object",
          properties: {
            index: { type: "integer" },
            status: { type: "string", enum: ["added", "updated", "deleted", "unchanged", "not_found", "skipped", "error"] },
            id: { type: "integer" },
            externalId: { type: "string" },
            error: { type: "string" }
          }
        }
      }
    }
  };

  return {
    openapi: "3.1.0",
    info: {
      title: "Kalender Agent API",
      version: "1.0.0",
      description: [
        "大学生向け生活管理アプリ Kalender に、予定とやること（課題の締切など）を書き込むためのAPI。",
        "使い方の目安：",
        "1. まず GET /summary で、今入っている予定・やること・時間割を確認する。",
        "2. Gmail や大学のポータルで見つけた『日時が決まっている予定』（試験、説明会、補講、面談など）は POST /events に送る。",
        "3. 『期限までにやること』（レポート・課題の提出、申し込み、支払いなど）は POST /todos に、締切の日付で送る。text の先頭に【締切 HH:MM】のように時刻を書くとわかりやすい。",
        "4. 休講・中止になったものは、同じ externalId で delete: true を送る。",
        "4b. 大学の学年暦（授業期間、冬休みなどの休み、休講日、祝日の授業日、『この日は月曜日の授業を行う』などの振替）は POST /academic に送る。時間割と出席がこれに合わせて正しくなる。",
        "5. 必ず externalId を付けて、同じ情報を二重に登録しないこと。",
        "日付・時刻はすべて日本時間。ユーザー本人が入力した項目（source の無いもの）は変更・削除できない。",
        "認証：Authorization: Bearer <連携キー（kal_で始まる）>。キーはユーザーが Kalender の画面で発行する。"
      ].join("\n")
    },
    servers: [{ url: `${origin}/api/agent` }],
    components: {
      securitySchemes: {
        kalenderKey: { type: "http", scheme: "bearer", description: "Kalender の連携キー（kal_…）" }
      }
    },
    security: [{ kalenderKey: [] }],
    paths: {
      "/summary": {
        get: {
          operationId: "getSummary",
          summary: "期間内の予定・やること・時間割を読む",
          parameters: [
            { name: "from", in: "query", schema: date, description: "開始日（省略時は今日）" },
            { name: "to", in: "query", schema: date, description: "終了日（省略時は開始日の14日後、最大120日）" }
          ],
          responses: {
            200: {
              description: "まとめ。todos には期間より前で終わっていないものも含む。",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      today: date,
                      timezone: { type: "string" },
                      from: date,
                      to: date,
                      events: { type: "array", items: { type: "object" } },
                      todos: { type: "array", items: { type: "object" } },
                      lessons: {
                        type: "array",
                        description: "時間割（day は曜日、period は時限）",
                        items: { type: "object" }
                      }
                    }
                  }
                }
              }
            },
            401: { description: "連携キーが正しくない" }
          }
        }
      },
      "/events": {
        post: {
          operationId: "upsertEvents",
          summary: "予定を追加・更新・削除する（1回に50件まで）",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["items"],
                  properties: {
                    source,
                    items: {
                      type: "array",
                      maxItems: 50,
                      items: {
                        type: "object",
                        properties: {
                          externalId,
                          date,
                          time: { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$", description: "開始時刻 HH:MM（任意）" },
                          title: { type: "string", maxLength: 100, description: "予定名（例：統計学 期末試験）" },
                          memo: { type: "string", maxLength: 300, description: "場所・持ち物・元メールの要点など（任意）" },
                          source,
                          delete: del
                        }
                      }
                    }
                  }
                },
                example: {
                  source: "Gmail",
                  items: [
                    {
                      externalId: "gmail:18c2f0a1b2c3:exam",
                      date: "2027-01-20",
                      time: "10:40",
                      title: "統計学 期末試験",
                      memo: "3号館301教室。電卓持ち込み可"
                    }
                  ]
                }
              }
            }
          },
          responses: {
            200: { description: "1件ずつの結果", content: { "application/json": { schema: result } } },
            400: { description: "送り方が正しくない" },
            401: { description: "連携キーが正しくない" }
          }
        }
      },
      "/academic": {
        post: {
          operationId: "upsertAcademicCalendar",
          summary: "学年暦（学期・休みの期間・休講日・授業日・振替）を登録する（1回に50件まで）",
          description:
            "type=term：学期（name, start, end）。type=off：休みの期間（name, start, end。1日だけなら end 省略可）。" +
            "type=day：1日の設定（date と dayType）。dayType は 休み（休講日・大学の休日）／授業日（祝日だが授業がある日）／振替（as の曜日の授業を行う日）。" +
            "day は日付ごとに1つで、本人が画面で決めた日は変更されない（status: skipped）。",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["items"],
                  properties: {
                    source,
                    items: {
                      type: "array",
                      maxItems: 50,
                      items: {
                        type: "object",
                        required: ["type"],
                        properties: {
                          type: { type: "string", enum: ["term", "off", "day"] },
                          externalId,
                          name: { type: "string", maxLength: 40, description: "学期や休みの名前（term・off）" },
                          start: { ...date, description: "開始日（term・off）" },
                          end: { ...date, description: "終了日（term・off、その日を含む）" },
                          date: { ...date, description: "対象の日（day）" },
                          dayType: { type: "string", enum: ["休み", "授業日", "振替"], description: "1日の種類（day）" },
                          as: {
                            type: "string",
                            enum: ["月曜日", "火曜日", "水曜日", "木曜日", "金曜日", "土曜日", "日曜日"],
                            description: "振替で行う授業の曜日（dayType=振替）"
                          },
                          note: { type: "string", maxLength: 40, description: "理由（例：大学祭、創立記念日）" },
                          source,
                          delete: del
                        }
                      }
                    }
                  }
                },
                example: {
                  source: "ポータル",
                  items: [
                    { type: "term", externalId: "portal:term:2026-fall", name: "後期", start: "2026-09-25", end: "2027-01-29" },
                    { type: "off", externalId: "portal:off:winter", name: "冬休み", start: "2026-12-26", end: "2027-01-06" },
                    { type: "day", externalId: "portal:day:2026-11-23", date: "2026-11-23", dayType: "授業日", note: "祝日授業日" },
                    { type: "day", externalId: "portal:day:2027-01-13", date: "2027-01-13", dayType: "振替", as: "月曜日", note: "月曜授業" }
                  ]
                }
              }
            }
          },
          responses: {
            200: { description: "1件ずつの結果", content: { "application/json": { schema: result } } },
            400: { description: "送り方が正しくない" },
            401: { description: "連携キーが正しくない" }
          }
        }
      },
      "/todos": {
        post: {
          operationId: "upsertTodos",
          summary: "やること（課題の締切など）を追加・更新・削除する（1回に50件まで）",
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["items"],
                  properties: {
                    source,
                    items: {
                      type: "array",
                      maxItems: 50,
                      items: {
                        type: "object",
                        properties: {
                          externalId,
                          date: { ...date, description: "締切日（日本時間, YYYY-MM-DD）" },
                          text: { type: "string", maxLength: 100, description: "やること（例：【締切 23:59】経済政策論 レポート提出）" },
                          done: { type: "boolean", description: "完了済みなら true（任意。省略すると変えない）" },
                          source,
                          delete: del
                        }
                      }
                    }
                  }
                },
                example: {
                  source: "ポータル",
                  items: [
                    {
                      externalId: "portal:notice:4821",
                      date: "2027-01-15",
                      text: "【締切 23:59】経済政策論 レポート提出（Moodle）"
                    }
                  ]
                }
              }
            }
          },
          responses: {
            200: { description: "1件ずつの結果", content: { "application/json": { schema: result } } },
            400: { description: "送り方が正しくない" },
            401: { description: "連携キーが正しくない" }
          }
        }
      }
    }
  };
}
