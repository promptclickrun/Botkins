// Lets a simulator show the real Messages sheet. For this test app only, never in Botkins: a simulator
// says it can't send texts, and its Messages sheet stops itself because ChatKit names calls that its
// own protocol there doesn't have (iOS 27.1). Loaded into the app and into the sheet's own process.
#import <Foundation/Foundation.h>
#import <objc/runtime.h>

static void (*original)(id, SEL, NSSet *, SEL, NSUInteger, BOOL);
static void tolerant(id self, SEL name, NSSet *classes, SEL call, NSUInteger index, BOOL reply) {
  @try { original(self, name, classes, call, index, reply); } @catch (NSException *problem) {}
}
static BOOL yes(id self, SEL name) { return YES; }

__attribute__((constructor)) static void install(void) {
  Method method = class_getInstanceMethod(NSXPCInterface.class, @selector(setClasses:forSelector:argumentIndex:ofReply:));
  original = (void *)method_getImplementation(method);
  method_setImplementation(method, (IMP)tolerant);
  Class sheet = NSClassFromString(@"MFMessageComposeViewController");
  if (sheet) method_setImplementation(class_getClassMethod(sheet, NSSelectorFromString(@"canSendText")), (IMP)yes);
}
