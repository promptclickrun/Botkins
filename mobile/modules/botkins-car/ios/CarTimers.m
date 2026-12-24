// JavaScript's timers while the car shows Botkins and the iPhone doesn't.
//
// React Native fires setTimeout and setInterval in step with the iPhone's own screen for as long as the app
// counts as in front, and by the clock once it is in the background (RCTTiming). With Botkins on the car's
// screen the app counts as in front while the iPhone is locked, or has no window at all. Nothing is drawn there,
// so no timer would come due: not the pause that ends a sentence, not the wait for the computer.
//
// React Native has no setting for this. Its keeper of timers is found here as it is made, and told by the two
// methods its own notifications call. tests/car-build.test.ts fails when an update of React Native renames one;
// then nothing here does anything. A build without the car's screen is left alone.
#import <UIKit/UIKit.h>
#import <objc/message.h>
#import <objc/runtime.h>

static NSString *const CarRole = @"CPTemplateApplicationSceneSessionRoleApplication";

@interface BotkinsCarTimers : NSObject
@end

@implementation BotkinsCarTimers

/// Set on JavaScript's thread, read on the main one.
static __weak id keeper;
static CFRunLoopRef javaScript;
/// Main thread only: this file put the timers on the clock.
static BOOL byClock;

+ (void)load {
  NSDictionary *manifest = [NSBundle.mainBundle objectForInfoDictionaryKey:@"UIApplicationSceneManifest"];
  if (!manifest[@"UISceneConfigurations"][CarRole]) return;
  Class timing = NSClassFromString(@"RCTTiming");
  // React Native's display link hands this to the timers once, on JavaScript's thread, before any JavaScript runs.
  SEL made = NSSelectorFromString(@"setPauseCallback:");
  Method method = class_getInstanceMethod(timing, made);
  if (!method || ![timing instancesRespondToSelector:[self clock]] || ![timing instancesRespondToSelector:[self frames]]) return;
  void (*original)(id, SEL, id) = (void (*)(id, SEL, id))method_getImplementation(method);
  method_setImplementation(method, imp_implementationWithBlock(^(id timers, id callback) {
    original(timers, made, callback);
    if (callback) [self keep:timers];
  }));

  for (NSNotificationName name in @[
         UISceneWillConnectNotification, UISceneDidActivateNotification, UISceneWillDeactivateNotification,
         UISceneWillEnterForegroundNotification, UISceneDidEnterBackgroundNotification, UISceneDidDisconnectNotification,
         // React Native goes back to the screen's pace on these by itself.
         UIApplicationDidBecomeActiveNotification, UIApplicationWillEnterForegroundNotification, UIDeviceProximityStateDidChangeNotification
       ]) {
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(changed) name:name object:nil];
  }
}

+ (SEL)clock { return NSSelectorFromString(@"appDidMoveToBackground"); }
+ (SEL)frames { return NSSelectorFromString(@"appDidMoveToForeground"); }

+ (void)keep:(id)timers {
  @synchronized(self) {
    keeper = timers;
    if (javaScript) CFRelease(javaScript);
    javaScript = (CFRunLoopRef)CFRetain(CFRunLoopGetCurrent());
  }
  dispatch_async(dispatch_get_main_queue(), ^{
    byClock = NO;
    [self decide];
  });
}

/// After everyone else heard of it, React Native too.
+ (void)changed {
  dispatch_async(dispatch_get_main_queue(), ^{ [self decide]; });
}

+ (void)decide {
  BOOL car = NO;
  BOOL phone = NO;
  for (UIScene *scene in UIApplication.sharedApplication.connectedScenes) {
    if ([scene.session.role isEqualToString:CarRole]) car = YES;
    if ([scene.session.role isEqualToString:UIWindowSceneSessionRoleApplication] && scene.activationState == UISceneActivationStateForegroundActive) phone = YES;
  }
  if (car && !phone) {
    // Said again each time: React Native may just have gone back.
    byClock = YES;
    [self tell:[self clock]];
  } else if (byClock) {
    byClock = NO;
    // In the background, or at an ear, React Native keeps the clock and goes back by itself.
    if (UIApplication.sharedApplication.applicationState != UIApplicationStateBackground && !UIDevice.currentDevice.proximityState) [self tell:[self frames]];
  }
}

/// On JavaScript's own thread, where timers are made: between two steps of making one, it could be left waiting for ever.
+ (void)tell:(SEL)what {
  @synchronized(self) {
    if (!javaScript) return;
    CFRunLoopPerformBlock(javaScript, kCFRunLoopDefaultMode, ^{
      @autoreleasepool {
        id timers = keeper;
        if (timers) ((void (*)(id, SEL))objc_msgSend)(timers, what);
      }
    });
    CFRunLoopWakeUp(javaScript);
  }
}

@end
