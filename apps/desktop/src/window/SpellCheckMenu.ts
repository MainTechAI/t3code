import * as Electron from "electron";

type SpellCheckIconKind = "add-to-dictionary" | "ignore";

// 16x16 pixel-art masks matching Word-style "book +" and "circle slash" glyphs.
const ADD_TO_DICTIONARY_GRID = [
  "................",
  "..##########....",
  "..#........#....",
  "..#.######.#....",
  "..#.######.#....",
  "..#........#....",
  "..#........#....",
  "..#........#....",
  "..#........#....",
  "..#.......#.....",
  "..#######.#.....",
  "..#.......#.#...",
  "..#......#####..",
  "..#######...#...",
  "............#...",
  "................",
] as const;

const IGNORE_WORD_GRID = [
  "................",
  ".....######.....",
  "...##......##...",
  "..#..........#..",
  "..#.##.......#..",
  ".#...##.......#.",
  ".#....##......#.",
  ".#.....##.....#.",
  ".#......##....#.",
  ".#.......##...#.",
  ".#........##..#.",
  "..#........##.#.",
  "..#..........#..",
  "...##......##...",
  ".....######.....",
  "................",
] as const;

function buildSpellCheckIcon(
  kind: SpellCheckIconKind,
  darkMode: boolean,
  platform: NodeJS.Platform,
): Electron.NativeImage | undefined {
  try {
    if (typeof Electron.nativeImage?.createFromBitmap !== "function") {
      return undefined;
    }
    const grid = kind === "add-to-dictionary" ? ADD_TO_DICTIONARY_GRID : IGNORE_WORD_GRID;
    const size = 16;
    const buffer = Buffer.alloc(size * size * 4);
    // Electron createFromBitmap uses BGRA on Windows/Linux and RGBA/template alpha on macOS.
    const channel = platform === "darwin" ? 0 : darkMode ? 235 : 42;
    for (let y = 0; y < size; y++) {
      const row = grid[y] ?? "";
      for (let x = 0; x < size; x++) {
        if (row[x] !== "#") continue;
        const offset = (y * size + x) * 4;
        buffer[offset] = channel;
        buffer[offset + 1] = channel;
        buffer[offset + 2] = channel;
        buffer[offset + 3] = 255;
      }
    }
    const image = Electron.nativeImage.createFromBitmap(buffer, {
      width: size,
      height: size,
      scaleFactor: 1,
    });
    if (image.isEmpty()) return undefined;
    if (platform === "darwin") image.setTemplateImage(true);
    return image;
  } catch {
    return undefined;
  }
}

export function createSpellCheckMenuHelper(input: {
  readonly platform: NodeJS.Platform;
  readonly isDarkMode: () => boolean;
}) {
  const sessionIgnoredWords = new Map<Electron.Session, Set<string>>();

  const addToDictionary = (session: Electron.Session, word: string): void => {
    sessionIgnoredWords.get(session)?.delete(word);
    session.addWordToSpellCheckerDictionary(word);
  };

  const ignoreForSession = (session: Electron.Session, word: string): void => {
    let words = sessionIgnoredWords.get(session);
    if (!words) {
      words = new Set<string>();
      sessionIgnoredWords.set(session, words);
    }
    words.add(word);
    session.addWordToSpellCheckerDictionary(word);
  };

  const clearSessionIgnoredWords = (): void => {
    for (const [session, words] of sessionIgnoredWords) {
      for (const word of words) {
        try {
          session.removeWordFromSpellCheckerDictionary(word);
        } catch {
          // Session may already be destroyed on shutdown.
        }
      }
    }
    sessionIgnoredWords.clear();
  };

  const getIcon = (kind: SpellCheckIconKind): Electron.NativeImage | undefined =>
    buildSpellCheckIcon(kind, input.isDarkMode(), input.platform);

  return {
    addToDictionary,
    ignoreForSession,
    clearSessionIgnoredWords,
    getIcon,
  };
}
