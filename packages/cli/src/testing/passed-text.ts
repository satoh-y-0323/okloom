import type { OutgoingText } from "../forge.ts";

/** 置き場所の実装だけを確かめるテストで、文を通した型にする（伏せる処理は outgoing.test.ts で確かめる） */
export const passedText = (text: string): OutgoingText => text as OutgoingText;
