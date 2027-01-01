// The only EventKit calls available to this desktop. Never look up a calendar or an event
// by ID, even if a user already granted more than write-only access in System Settings.
#import <EventKit/EventKit.h>
#import <Foundation/Foundation.h>

enum { Unavailable, Ask, Denied, Granted };

int bk_calendar_status(void) {
    @autoreleasepool {
        if (@available(macOS 14.0, *)) {
            switch ([EKEventStore authorizationStatusForEntityType:EKEntityTypeEvent]) {
                case EKAuthorizationStatusNotDetermined: return Ask;
                case EKAuthorizationStatusDenied: return Denied;
                case EKAuthorizationStatusWriteOnly:
                case EKAuthorizationStatusFullAccess: return Granted;
                default: break; // Restricted or unknown.
            }
        }
        return Unavailable;
    }
}

// Invoke done exactly once. A pending prompt must never block app exit.
void bk_calendar_request(void *context, void (*done)(void *)) {
    @autoreleasepool {
        if (@available(macOS 14.0, *)) {
            if (bk_calendar_status() == Ask) {
                EKEventStore *store = [EKEventStore new];
                [store requestWriteOnlyAccessToEventsWithCompletion:^(BOOL granted, NSError *error) {
                    (void)store; // Retain the store until the asynchronous reply.
                    done(context);
                }];
                return;
            }
        }
        done(context);
    }
}

int bk_calendar_create(const char *title, double start, double end) {
    @autoreleasepool {
        if (bk_calendar_status() != Granted) return 0;
        EKEventStore *store = [EKEventStore new];
        EKCalendar *calendar = store.defaultCalendarForNewEvents;
        if (!calendar) return 0;
        EKEvent *event = [EKEvent eventWithEventStore:store];
        event.calendar = calendar;
        event.title = [NSString stringWithUTF8String:title];
        event.startDate = [NSDate dateWithTimeIntervalSince1970:start];
        event.endDate = [NSDate dateWithTimeIntervalSince1970:end];
        return [store saveEvent:event span:EKSpanThisEvent commit:YES error:NULL] ? 1 : 0;
    }
}
