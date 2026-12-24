/** What showing a file on its computer's disk is called there. */
export const revealWord = () => (/Mac/i.test(navigator.platform) ? "Show in Finder" : /Win/i.test(navigator.platform) ? "Show in File Explorer" : "Show in folder");
