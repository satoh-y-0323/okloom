CREATE TABLE loans (
    id INTEGER PRIMARY KEY,
    book_id INTEGER NOT NULL REFERENCES books (id),
    member_id INTEGER NOT NULL REFERENCES members (id),
    lent_on TEXT NOT NULL,
    due_on TEXT NOT NULL,
    returned_on TEXT
);

-- 1 冊の本を同時に 2 人へ貸さない
CREATE UNIQUE INDEX loans_active_book ON loans (book_id) WHERE returned_on IS NULL;
