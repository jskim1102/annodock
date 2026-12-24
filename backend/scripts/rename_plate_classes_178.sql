-- One-time conversion for 번호인식_번호. Run the whole transaction together.
BEGIN;
CREATE TEMP TABLE plate_names (
    class_id integer PRIMARY KEY, old_name text UNIQUE, new_name text UNIQUE
) ON COMMIT DROP;
INSERT INTO plate_names VALUES
    (0, '0', '0'),
    (1, '1', '1'),
    (2, '2', '2'),
    (3, '3', '3'),
    (4, '4', '4'),
    (5, '5', '5'),
    (6, '6', '6'),
    (7, '7', '7'),
    (8, '8', '8'),
    (9, '9', '9'),
    (10, 'GA', '가'),
    (11, 'NA', '나'),
    (12, 'DA', '다'),
    (13, 'RA', '라'),
    (14, 'MA', '마'),
    (15, 'BA', '바'),
    (16, 'SA', '사'),
    (17, 'A', '아'),
    (18, 'JA', '자'),
    (19, 'GEO', '거'),
    (20, 'NEO', '너'),
    (21, 'DEO', '더'),
    (22, 'REO', '러'),
    (23, 'MEO', '머'),
    (24, 'BEO', '버'),
    (25, 'SEO', '서'),
    (26, 'EO', '어'),
    (27, 'JEO', '저'),
    (28, 'GO', '고'),
    (29, 'NO', '노'),
    (30, 'DO', '도'),
    (31, 'RO', '로'),
    (32, 'MO', '모'),
    (33, 'BO', '보'),
    (34, 'SO', '소'),
    (35, 'O', '오'),
    (36, 'JO', '조'),
    (37, 'GU', '구'),
    (38, 'NU', '누'),
    (39, 'DU', '두'),
    (40, 'RU', '루'),
    (41, 'MU', '무'),
    (42, 'BU', '부'),
    (43, 'SU', '수'),
    (44, 'U', '우'),
    (45, 'JU', '주'),
    (46, 'HA', '하'),
    (47, 'HEO', '허'),
    (48, 'HO', '호'),
    (49, 'BAE', '배'),
    (50, 'SEL', '서울'),
    (51, 'BSN', '부산'),
    (52, 'DGU', '대구'),
    (53, 'INC', '인천'),
    (54, 'KWJ', '광주'),
    (55, 'DJN', '대전'),
    (56, 'ULS', '울산'),
    (57, 'KYG', '경기'),
    (58, 'KWN', '강원'),
    (59, 'CHB', '충북'),
    (60, 'JNB', '전북'),
    (61, 'JNN', '전남'),
    (62, 'KYB', '경북'),
    (63, 'KYN', '경남'),
    (64, 'JEJ', '제주'),
    (65, 'SEJ', '세종'),
    (66, 'CHN', '충남');

DO $$
BEGIN
    PERFORM 1 FROM projects WHERE id = 178 AND workspace_id = 129
        AND name = '번호인식_번호' AND archived_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Target project changed';
    END IF;
    PERFORM id FROM datasets WHERE project_id = 178 ORDER BY id FOR UPDATE;
    IF (SELECT array_agg(id::int ORDER BY id) FROM datasets
        WHERE project_id = 178 AND NOT is_placeholder)
        IS DISTINCT FROM ARRAY[623, 627] THEN
        RAISE EXCEPTION 'Dataset list changed';
    END IF;

    PERFORM 1 FROM project_classes WHERE project_id = 178 FOR UPDATE;
    PERFORM 1 FROM dataset_classes WHERE dataset_id IN (623, 627) FOR UPDATE;
    IF (SELECT count(*) FROM project_classes WHERE project_id = 178) <> 67
       OR (SELECT count(*) FROM dataset_classes WHERE dataset_id IN (623, 627)) <> 134
       OR (SELECT count(*) FROM project_classes c JOIN plate_names m USING (class_id)
           WHERE project_id = 178 AND upload_dataset_id IS NULL
           AND c.name IN (m.old_name, m.new_name)) <> 67
       OR (SELECT count(*) FROM dataset_classes c JOIN plate_names m USING (class_id)
           WHERE dataset_id IN (623, 627) AND c.name IN (m.old_name, m.new_name)) <> 134 THEN
        RAISE EXCEPTION 'Class catalog changed';
    END IF;

    UPDATE project_classes c SET name = m.new_name FROM plate_names m
    WHERE project_id = 178 AND c.class_id = m.class_id AND c.name <> m.new_name;
    IF FOUND THEN
        UPDATE projects SET updated_at = now() WHERE id = 178;
    END IF;
    UPDATE dataset_classes c SET name = m.new_name FROM plate_names m
    WHERE dataset_id IN (623, 627) AND c.class_id = m.class_id AND c.name <> m.new_name;
END $$;
COMMIT;
