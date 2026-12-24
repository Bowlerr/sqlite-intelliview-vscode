/**
 * Prepare text from outside, such as a table's name or an error, for VS Code's own messages and lists.
 * VS Code gives some characters there a meaning of their own, for links and icons. An invisible
 * character between them makes sure that the text is shown as it is.
 */
export function plainText(text: string): string {
    return text.replace(/[\]$](?=\()/g, '$&\u200B');
}
