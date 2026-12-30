/**
 * 한국생산성본부 HRD아카이브 - Vercel Serverless API 프록시
 *
 * 역할:
 * 1. Vercel 환경변수(GOOGLE_SHEET_ID)에서만 시트 ID를 읽어 브라우저 노출을 차단합니다.
 * 2. 구글 스프레드시트 시트1·시트2를 서버에서 병합한 뒤, 화면에 필요한 공개 필드만 선별해 JSON으로 반환합니다.
 * 3. Vercel Edge CDN 캐싱(5분)을 적용해 응답 속도를 높이고 구글 요청 제한을 방지합니다.
 */

// 문자열 정리 유틸리티
const cleanStr = (val) => {
    if (val === null || val === undefined) return "";
    return String(val).replace(/^["']|["']$/g, '').replace(/\\n/g, '\n').trim();
};

// 안전한 http/https URL 검증
const getSafeUrl = (val) => {
    const s = cleanStr(val);
    if (!s) return "";
    return /^https?:\/\//i.test(s) ? s : "";
};

// 고유 ID 생성용 정규화
const normalize = (str) => (str ? String(str).toLowerCase().replace(/[^a-z0-9가-힣]/g, '') : '');

// 셀 내부 줄바꿈과 쉼표를 안전하게 처리하는 RFC-4180 호환 CSV 파서
const parseCSV = (input) => {
    const text = String(input || "").replace(/^\uFEFF/, '');
    const rows = [];
    let row = [];
    let field = "";
    let inQuotes = false;

    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        const next = text[i + 1];

        if (inQuotes) {
            if (ch === '"' && next === '"') {
                field += '"';
                i++;
            } else if (ch === '"') {
                inQuotes = false;
            } else {
                field += ch;
            }
        } else {
            if (ch === '"') {
                inQuotes = true;
            } else if (ch === ',') {
                row.push(field);
                field = "";
            } else if (ch === '\r' && next === '\n') {
                row.push(field);
                rows.push(row);
                row = [];
                field = "";
                i++;
            } else if (ch === '\n' || ch === '\r') {
                row.push(field);
                rows.push(row);
                row = [];
                field = "";
            } else {
                field += ch;
            }
        }
    }
    if (field.length > 0 || row.length > 0) {
        row.push(field);
        rows.push(row);
    }
    return rows;
};

module.exports = async function handler(req, res) {
    // GET 요청만 허용
    if (req.method !== 'GET') {
        res.setHeader('Allow', 'GET');
        return res.status(405).json({ error: 'Method Not Allowed' });
    }

    // Vercel 환경변수에서 시트 정보 읽기 (코드에 시트 ID를 하드코딩하지 않음)
    const sheetId = process.env.GOOGLE_SHEET_ID;
    const sheet1Gid = process.env.GOOGLE_SHEET1_GID || '0';
    const sheet2Gid = process.env.GOOGLE_SHEET2_GID || '210774815';

    if (!sheetId) {
        return res.status(500).json({
            error: '서버 환경변수(GOOGLE_SHEET_ID)가 설정되지 않았습니다.'
        });
    }

    const csvUrlS1 = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/export?format=csv&gid=${encodeURIComponent(sheet1Gid)}`;
    const csvUrlS2 = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(sheetId)}/export?format=csv&gid=${encodeURIComponent(sheet2Gid)}`;

    try {
        const [res1, res2] = await Promise.all([
            fetch(csvUrlS1),
            fetch(csvUrlS2)
        ]);

        if (!res1.ok || !res2.ok) {
            throw new Error(`Upstream fetch failed (${res1.status}, ${res2.status})`);
        }

        const [text1, text2] = await Promise.all([res1.text(), res2.text()]);
        const rowsS1 = parseCSV(text1);
        const rowsS2 = parseCSV(text2);

        const isSheetError = (val) => /^#(N\/A|REF!|VALUE!|NAME\?|DIV\/0!|NUM!|ERROR!)$/i.test(val);

        // 시트1 매핑: A(0)제목, B(1)소개, C(2)대상, D(3)목표, E(4)내용, F(5)분야, G(6)차시, H(7)시간, I(8)과정코드, M(12)/N(13)맛보기강의·개발연도
        const detailsMap = {};
        rowsS1.slice(2).forEach((row) => {
            const title = cleanStr(row[0]);
            if (title && !isSheetError(title)) {
                const rawCol13 = cleanStr(row[13]);
                const devYear = /^(19|20)\d{2}$/.test(rawCol13) ? Number(rawCol13) : 0;
                detailsMap[title] = {
                    title,
                    intro: cleanStr(row[1]),
                    target: cleanStr(row[2]),
                    goal: cleanStr(row[3]),
                    content: cleanStr(row[4]),
                    category: cleanStr(row[5]),
                    sessions: cleanStr(row[6]),
                    hours: parseFloat(cleanStr(row[7])) || 0,
                    courseCode: cleanStr(row[8]),
                    devYear,
                    sampleLink: getSafeUrl(row[13]) || getSafeUrl(row[12])
                };
            }
        });

        // 시트2 매핑 및 공개 필드 화이트리스트 구성 (내부 메모·비공개 열 차단)
        const courses = rowsS2
            .slice(2)
            .filter((row) => {
                if (row.length < 2) return false;
                const title = cleanStr(row[1]);
                return Boolean(title) && !isSheetError(title);
            })
            .map((row, idx) => {
                const title = cleanStr(row[1]);
                const detail = detailsMap[title] || {};
                const summaryCategory = cleanStr(row[5]) || detail.category || '일반';

                return {
                    id: `course_${idx}_${normalize(title).slice(0, 16)}`,
                    title,
                    intro: detail.intro || cleanStr(row[2]),
                    target: detail.target || cleanStr(row[3]),
                    goal: detail.goal || cleanStr(row[4]),
                    content: detail.content || '',
                    category: detail.category || summaryCategory,
                    sessions: detail.sessions || '',
                    hours: detail.hours || 0,
                    courseCode: detail.courseCode || '',
                    devYear: detail.devYear || 0,
                    sampleLink: detail.sampleLink || '',
                    summaryIntro: cleanStr(row[2]) || detail.intro || '',
                    summaryTarget: cleanStr(row[3]) || detail.target || '',
                    summaryGoal: cleanStr(row[4]) || detail.goal || '',
                    summaryCategory,
                    thumbnail: getSafeUrl(row[6])
                };
            });

        // Vercel Edge 캐싱: 5분 신선 유지 + 10분 백그라운드 갱신
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'public, s-maxage=300, stale-while-revalidate=600');
        res.setHeader('X-Content-Type-Options', 'nosniff');

        return res.status(200).json({
            updatedAt: new Date().toISOString(),
            count: courses.length,
            courses
        });
    } catch (err) {
        console.error('Vercel Courses Proxy Error:', err.message);
        return res.status(502).json({
            error: '교육과정 데이터를 불러오는 중 오류가 발생했습니다.'
        });
    }
};
