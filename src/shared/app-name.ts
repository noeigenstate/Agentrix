// The app's former name in what earlier versions saved, as the window shows it now. The saved text itself stays: the marks in it are matched elsewhere.

// The marks that open the app's own messages to an agent ("[Agentrix] …", "[Agentrix notice <id>] …").
export const shownMarks = (text: string) => text.replace(/\[Agentrix(?=\]| notice )/g, '[Kapelo');
// A sentence the app wrote for the owner; the name inside a path, a file's name or an address stays.
export const shownName = (sentence: string) => sentence.replace(/(?<![\w\\/.-])Agentrix(?![\w\\/-]|\.\w)/g, 'Kapelo');
